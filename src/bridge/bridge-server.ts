import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  validSettingId,
  validateModelSelection,
} from '../shared/run-settings.js';
import type { Project } from '../shared/desktop-api.js';
import {
  createEntry,
  createPDF,
  downloadFile,
  fileIdentity,
  moveFile,
  WorkspaceMoveConflict,
  listDirectory,
  maxPDFBytes,
  readFile,
  readPDF,
  saveFile,
} from '../workspace/workspace-files.js';
import { InvalidRepositoryError } from '../projects/project-registry.js';
import {
  ActiveChatDeletionError,
  MissingChatInkError,
  type ChatService,
} from '../jobs/chat-service.js';
import { validInkPage, validInkRevision } from '../notebook/notebook-store.js';
import { validChatFileReference } from '../shared/file-excerpt.js';
import { locateMessage, revisionsOf } from '../shared/message-history.js';
import type {
  ChatInkPage,
  ChatJob,
  Conversation,
  MessageRevision,
  Passage,
  RunSettings,
} from '../shared/notebook-api.js';
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const maxBodyBytes = 64 * 1024;
const maxImageBytes = 2 * 1024 * 1024;
const maxImageBase64 = 4 * Math.ceil(maxImageBytes / 3);

class BridgeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BridgeToken {
  readonly value: string;
  readonly projectIds: () => Promise<ReadonlySet<string>>;
}

export interface BridgeOptions {
  readonly token: BridgeToken;
  readonly projects: () => Promise<readonly Project[]>;
  readonly manageNotebook?: boolean;
  readonly removeProject?: (id: string) => Promise<void>;
  readonly addProject?: (path: string) => Promise<Project>;
  readonly canWrite?: (project: Project) => Promise<boolean>;
  readonly folderPicker?: {
    readonly root: string;
    readonly addFolder: (path: string) => Promise<Project>;
    readonly canCreate: () => Promise<boolean>;
  };
  readonly chats: ChatService;
  readonly runtime: 'demo' | 'codex';
}

interface BridgeMessage {
  id: string;
  revisionId: string;
  role: 'user' | 'assistant';
  source: string;
  imageId?: string;
  inkPage?: ChatInkPage;
}

interface BridgeRun {
  id: string;
  requestId: string;
  status: ChatJob['status'];
  projectWrite?: true;
  error?: string;
  activity?: ChatJob['activity'];
  turnId?: string;
  canSteer?: boolean;
  steering?: ChatJob['steering'];
  queueNext?: true;
  questionId?: string;
}

function remoteControlAllowed(
  job: ChatJob | undefined,
  projectWrite: boolean,
): boolean {
  return (
    job?.settings?.harness === 'codex' &&
    (job.settings.mode === 'ask' ||
      (job.settings.projectWriteOnly === true && projectWrite))
  );
}

function wireRun(job: ChatJob, live?: { projectWrite: boolean }): BridgeRun {
  const { steps, summary, usage } = job.activity ?? {};
  const legacyActivity = {
    ...(steps ? { steps } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(usage ? { usage } : {}),
  };
  return {
    id: job.id,
    requestId: job.requestId ?? job.id,
    status: job.status,
    ...(job.settings?.projectWriteOnly ? { projectWrite: true as const } : {}),
    ...(live && job.activity
      ? { activity: job.activity }
      : Object.keys(legacyActivity).length
        ? { activity: legacyActivity }
        : {}),
    ...(live
      ? {
          ...(job.turnId ? { turnId: job.turnId } : {}),
          canSteer:
            job.status === 'running' &&
            !!job.turnId &&
            remoteControlAllowed(job, live.projectWrite),
          ...(job.steering?.length ? { steering: job.steering } : {}),
          ...(job.queueNext ? { queueNext: true as const } : {}),
        }
      : {}),
    ...(job.status === 'failed'
      ? { error: 'The run failed. See ResOS for details.' }
      : {}),
  };
}

interface BridgeAnchor {
  conversationId: string;
  messageId: string;
  revisionId: string;
  startByte: number;
  endByte: number;
  quote: string;
}

function messageRevision(
  conversation: Conversation,
  messageId: string,
  revisionId: string,
): { id: string; revision: MessageRevision } | undefined {
  const located = locateMessage(conversation, messageId);
  if (
    !located ||
    ('status' in located.message &&
      ['queued', 'running'].includes(located.message.status))
  )
    return undefined;
  const revision = revisionsOf(located.message).find(
    (entry) => entry.id === revisionId,
  );
  return revision ? { id: located.message.id, revision } : undefined;
}

function wireAnchor(
  passage: Passage,
  conversations: readonly Conversation[],
): BridgeAnchor {
  const parent = conversations.find(({ id }) => id === passage.conversationId);
  const saved =
    parent && messageRevision(parent, passage.messageId, passage.revisionId);
  if (!saved) throw new Error('Stored discussion source cannot be resolved.');
  const { text } = saved.revision;
  return {
    conversationId: passage.conversationId,
    messageId: passage.messageId,
    revisionId: passage.revisionId,
    startByte: Buffer.byteLength(text.slice(0, passage.start), 'utf8'),
    endByte: Buffer.byteLength(text.slice(0, passage.end), 'utf8'),
    quote: passage.quote,
  };
}

function byteOffsetToStringIndex(
  text: string,
  byteOffset: number,
): number | undefined {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return undefined;
  const bytes = Buffer.from(text, 'utf8');
  if (byteOffset > bytes.length) return undefined;
  if (
    byteOffset > 0 &&
    byteOffset < bytes.length &&
    (bytes[byteOffset]! & 0xc0) === 0x80
  )
    return undefined;
  const prefix = bytes.subarray(0, byteOffset).toString('utf8');
  if (Buffer.byteLength(prefix, 'utf8') !== byteOffset) return undefined;
  return prefix.length;
}

function equalToken(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function snapshot(
  conversation: Conversation,
  conversations: readonly Conversation[],
  live?: { projectWrite: boolean; pendingRequests: unknown },
) {
  const messages: BridgeMessage[] = [];
  const runs: BridgeRun[] = [];
  for (const turn of conversation.turns) {
    const question = turn.revisions?.at(-1);
    messages.push({
      id: turn.id,
      revisionId: question?.id ?? turn.id,
      role: 'user',
      source: question?.text ?? turn.question,
      ...(turn.imageId ? { imageId: turn.imageId } : {}),
      ...(turn.inkPage ? { inkPage: turn.inkPage } : {}),
    });
    for (const job of turn.jobs) {
      if (job.answer || job.status === 'complete') {
        const answer = job.revisions?.at(-1);
        messages.push({
          id: job.id,
          revisionId: answer?.id ?? job.id,
          role: 'assistant',
          source: answer?.text ?? job.answer,
        });
      }
      const run = wireRun(job, live);
      runs.push(live ? { ...run, questionId: turn.id } : run);
    }
  }
  const discussions = conversations
    .filter(({ source }) => source?.conversationId === conversation.id)
    .map((child) => ({
      id: child.id,
      title: child.title,
      source: wireAnchor(child.source!, conversations),
    }));
  return {
    id: conversation.id,
    title: conversation.title,
    messages,
    runs,
    ...(conversation.files?.length ? { files: conversation.files } : {}),
    ...(conversation.inkPDFRevision
      ? { inkPDFRevision: conversation.inkPDFRevision }
      : {}),
    ...(live ? { pendingRequests: live.pendingRequests } : {}),
    ...(conversation.source
      ? { source: wireAnchor(conversation.source, conversations) }
      : {}),
    discussions,
  };
}

function visiblePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 4096 &&
    (path === '' ||
      path
        .split('/')
        .every((part) => part && !part.startsWith('.') && !part.includes('\0')))
  );
}

async function createBridgeEntry(
  request: IncomingMessage,
  root: string,
  foldersOnly: boolean,
) {
  const body = await readJson(request);
  if (
    !body ||
    typeof body !== 'object' ||
    !('path' in body) ||
    !visiblePath(body.path) ||
    !('name' in body) ||
    typeof body.name !== 'string' ||
    !body.name.trim() ||
    body.name.includes('/') ||
    body.name.startsWith('.') ||
    Buffer.byteLength(body.name) > 255 ||
    Array.from(body.name).some((character) => character.charCodeAt(0) < 32) ||
    !('kind' in body) ||
    (body.kind !== 'directory' && (foldersOnly || body.kind !== 'file'))
  )
    throw new BridgeHttpError(400, 'Enter a valid file or folder name.');
  try {
    return await createEntry(root, body.path, body.name, body.kind);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new BridgeHttpError(
        409,
        'A file or folder with that name already exists.',
      );
    throw new BridgeHttpError(
      400,
      'Could not create the entry in this folder.',
    );
  }
}

async function readBody(
  request: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > limit)
      throw new BridgeHttpError(400, 'Request body is too large.');
    chunks.push(data);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(
  request: IncomingMessage,
  limit = maxBodyBytes,
): Promise<unknown> {
  const body = await readBody(request, limit);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return JSON.parse(text) as unknown;
  } catch {
    throw new BridgeHttpError(400, 'Request body must be valid JSON.');
  }
}

function readImageUpload(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length > maxImageBase64)
    throw new BridgeHttpError(400, 'Attach a JPEG of at most 2 MB.');
  const bytes = Buffer.from(value, 'base64');
  if (
    bytes.length < 5 ||
    bytes.length > maxImageBytes ||
    bytes.toString('base64') !== value ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff ||
    bytes.at(-2) !== 0xff ||
    bytes.at(-1) !== 0xd9
  )
    throw new BridgeHttpError(400, 'Attach a JPEG of at most 2 MB.');
  return bytes;
}

function pathSegments(pathname: string): string[] | undefined {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.some((part) => !identifier.test(part))) return undefined;
  return parts;
}

export class BridgeServer {
  private server?: Server;
  private readonly streams = new Set<ServerResponse>();

  constructor(private readonly options: BridgeOptions) {}

  async listen(port = 0, host = '127.0.0.1'): Promise<{ port: number }> {
    if (this.server) throw new Error('Bridge is already running.');
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Bridge failed to bind a TCP port.');
    return { port: address.port };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    for (const response of this.streams) response.end();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }

  private async liveState(project: Project, chat: Conversation) {
    const projectWrite = (await this.options.canWrite?.(project)) === true;
    const jobs = chat.turns.flatMap(({ jobs }) => jobs);
    return {
      projectWrite,
      pendingRequests: {
        questions: this.options.chats
          .listQuestions(project.id)
          .filter(({ chatId }) => chatId === chat.id)
          .map((request) => ({
            ...request,
            canAnswer:
              !request.questions.some(({ secret }) => secret) &&
              remoteControlAllowed(
                jobs.find(({ id }) => id === request.jobId),
                projectWrite,
              ),
          })),
        approvals: this.options.chats
          .listApprovals(project.id)
          .filter(({ chatId }) => chatId === chat.id)
          .map((request) => ({ ...request, canDecline: projectWrite })),
      },
    };
  }

  private async answerLiveRequest(
    project: Project,
    chat: Conversation,
    id: string,
    body: unknown,
  ) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BridgeHttpError(
        400,
        'Provide a question answer or approval decision.',
      );
    const live = await this.liveState(project, chat);
    const question = live.pendingRequests.questions.find(
      (item) => item.id === id,
    );
    const approval = live.pendingRequests.approvals.find(
      (item) => item.id === id,
    );
    if (!question && !approval)
      throw new BridgeHttpError(
        409,
        'This request is no longer pending in this chat.',
      );
    if (question) {
      if (!question.canAnswer)
        throw new BridgeHttpError(403, 'Answer this request on the desktop.');
      if (!('answers' in body) || 'accept' in body)
        throw new BridgeHttpError(
          400,
          'Provide answers or dismiss this question.',
        );
      try {
        this.options.chats.answerQuestions(
          project.id,
          chat.id,
          id,
          body.answers,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new BridgeHttpError(
          error.message.includes('no longer pending') ? 409 : 400,
          error.message,
        );
      }
      return;
    }
    if (
      !('accept' in body) ||
      typeof body.accept !== 'boolean' ||
      'answers' in body
    )
      throw new BridgeHttpError(400, 'Provide a boolean approval decision.');
    if (body.accept || !approval?.canDecline)
      throw new BridgeHttpError(
        403,
        'This approval is controlled on the desktop.',
      );
    try {
      this.options.chats.decideApproval(project.id, id, false, chat.id);
    } catch {
      throw new BridgeHttpError(
        409,
        'This request is no longer pending in this chat.',
      );
    }
  }

  private streamRun(
    response: ServerResponse,
    projectId: string,
    chatId: string,
    runId: string,
    liveProject?: Project,
  ): void {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    this.streams.add(response);

    let previous: string | undefined;
    let previousRun: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirty = false;
    let busy = false;
    let closed = false;

    const publish = async () => {
      timer = undefined;
      busy = true;
      dirty = false;
      try {
        if (!(await this.options.token.projectIds()).has(projectId)) {
          response.end();
          return;
        }
        const chats = await this.options.chats.list(projectId);
        if (closed || response.writableEnded) return;
        const chat = chats.find(({ id }) => id === chatId);
        const turn = chat?.turns.find(({ jobs }) =>
          jobs.some(({ id }) => id === runId),
        );
        const job = turn?.jobs.find(({ id }) => id === runId);
        if (!chat || !turn || !job) {
          response.end();
          return;
        }
        const live = liveProject
          ? await this.liveState(liveProject, chat)
          : undefined;
        if (closed || response.writableEnded) return;
        const run = wireRun(job, live);
        const requests = live ? { pendingRequests: live.pendingRequests } : {};
        const runKey = JSON.stringify([run, requests]);
        if (previous !== job.answer || previousRun !== runKey) {
          const reset =
            previous === undefined || !job.answer.startsWith(previous);
          const text = reset ? job.answer : job.answer.slice(previous?.length);
          response.write(
            'data: ' +
              JSON.stringify({
                run,
                questionId: turn.id,
                reset,
                text,
                ...requests,
              }) +
              '\n\n',
          );
          previous = job.answer;
          previousRun = runKey;
        }
        if (job.status !== 'queued' && job.status !== 'running') response.end();
      } catch {
        response.destroy();
      } finally {
        busy = false;
        if (dirty) schedule();
      }
    };

    const schedule = () => {
      dirty = true;
      if (
        !closed &&
        !busy &&
        !timer &&
        !response.writableNeedDrain &&
        !response.writableEnded
      ) {
        timer = setTimeout(() => void publish(), 80);
      }
    };

    const unsubscribe = this.options.chats.subscribe((changedProject) => {
      if (changedProject === projectId) schedule();
    });
    const heartbeat = setInterval(() => {
      if (!response.writableNeedDrain && !response.writableEnded) {
        response.write(': heartbeat\n\n');
      }
      schedule();
    }, 10_000);
    response.on('drain', schedule);
    response.once('close', () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      unsubscribe();
      this.streams.delete(response);
    });
    schedule();
  }

  private async modelCatalog(project: Project) {
    try {
      return await this.options.chats.harnessCatalog(project.root);
    } catch {
      throw new BridgeHttpError(
        503,
        'ResOS could not load the Codex model catalog.',
      );
    }
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const auth = request.headers.authorization;
      const match = typeof auth === 'string' && /^Bearer (.+)$/.exec(auth);
      if (!match || !equalToken(match[1]!, this.options.token.value)) {
        send(response, 401, { error: 'Invalid bearer token.' });
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const codex = this.options.runtime === 'codex';
      const optIn = codex && url.searchParams.get('liveControls') === '1';
      const parts = pathSegments(url.pathname);
      if (!parts) {
        send(response, 404, { error: 'Resource not found.' });
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 2 &&
        parts[0] === 'v1' &&
        parts[1] === 'capabilities'
      ) {
        send(response, 200, {
          features: [
            'discussions',
            'images',
            'runEvents',
            'runContext',
            'chatTree',
            'recentAnswers',
            'createChat',
            'renameChat',
            ...(this.options.manageNotebook ? ['deleteChat'] : []),
            ...(this.options.manageNotebook && this.options.removeProject
              ? ['removeProject']
              : []),
            'projectFiles',
            'chatFiles',
            'chatInkPDF',
            'projectPDFs',
            'workspaceDownload',
            ...(codex
              ? [
                  'runModelSettings',
                  'structuredRunActivity',
                  'runSteering',
                  'queuedFollowUps',
                  'pendingRunRequests',
                ]
              : []),
            ...(codex && this.options.chats.supportsSkills()
              ? ['projectSkills']
              : []),
            ...(this.options.canWrite && this.options.runtime === 'codex'
              ? ['projectWriteRuns']
              : []),
            ...(this.options.folderPicker ? ['folderPicker'] : []),
            ...((await this.options.folderPicker?.canCreate())
              ? ['sharedFolderCreate']
              : []),
            ...(this.options.addProject ? ['addProject'] : []),
          ],
        });
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 2 &&
        parts[0] === 'v1' &&
        parts[1] === 'projects' &&
        this.options.addProject
      ) {
        const body = await readJson(request);
        const path =
          body && typeof body === 'object' && 'path' in body
            ? body.path
            : undefined;
        if (
          typeof path !== 'string' ||
          !path.trim() ||
          path.length > 4096 ||
          Array.from(path).some((character) => character.charCodeAt(0) < 32)
        )
          throw new BridgeHttpError(400, 'Enter a Linux repository path.');
        try {
          const { id, name } = await this.options.addProject(path.trim());
          send(response, 200, { id, name });
        } catch (error) {
          if (!(error instanceof InvalidRepositoryError)) throw error;
          throw new BridgeHttpError(
            400,
            'Choose an existing Git repository inside the folder shared by ResOS.',
          );
        }
        return;
      }
      const picker = this.options.folderPicker;
      if (picker && parts[0] === 'v1' && parts[1] === 'folders') {
        if (parts.length === 2 && request.method === 'GET') {
          const path = url.searchParams.get('path') ?? '';
          if (!visiblePath(path))
            throw new BridgeHttpError(404, 'Folder not found.');
          try {
            const entries = await listDirectory(picker.root, path);
            send(
              response,
              200,
              entries.filter(
                ({ kind, name }) =>
                  kind === 'directory' && !name.startsWith('.'),
              ),
            );
          } catch {
            throw new BridgeHttpError(404, 'Folder not found.');
          }
          return;
        }
        if (parts.length === 2 && request.method === 'POST') {
          if (!(await picker.canCreate()))
            throw new BridgeHttpError(403, 'Folder creation is disabled here.');
          send(
            response,
            201,
            await createBridgeEntry(request, picker.root, true),
          );
          return;
        }
        if (
          parts.length === 3 &&
          parts[2] === 'project' &&
          request.method === 'POST'
        ) {
          const body = await readJson(request);
          if (
            !body ||
            typeof body !== 'object' ||
            !('path' in body) ||
            !visiblePath(body.path) ||
            !body.path
          )
            throw new BridgeHttpError(
              400,
              'Choose a folder inside the shared directory.',
            );
          try {
            const { id, name } = await picker.addFolder(body.path);
            send(response, 200, { id, name });
          } catch (error) {
            if (!(error instanceof InvalidRepositoryError)) throw error;
            throw new BridgeHttpError(404, 'Folder not found.');
          }
          return;
        }
      }
      const projectIds = await this.options.token.projectIds();
      const projects = (await this.options.projects()).filter((project) =>
        projectIds.has(project.id),
      );
      if (
        request.method === 'GET' &&
        parts.length === 2 &&
        parts[0] === 'v1' &&
        parts[1] === 'recent-answers'
      ) {
        const answers = [];
        for (const project of projects) {
          const conversations = await this.options.chats.list(project.id);
          for (const conversation of conversations) {
            for (const turn of conversation.turns) {
              for (const job of turn.jobs) {
                if (job.status !== 'complete') continue;
                const revisions = job.revisions;
                const text = revisions?.at(-1)?.text ?? job.answer;
                if (!text.trim()) continue;
                const finishedAt =
                  Date.parse(
                    job.finishedAt ??
                      revisions?.[0]?.createdAt ??
                      job.startedAt ??
                      job.submittedAt ??
                      '',
                  ) / 1000;
                if (!Number.isFinite(finishedAt)) continue;
                answers.push({
                  projectId: project.id,
                  projectName: project.name,
                  conversationId: conversation.id,
                  conversationTitle: conversation.title,
                  messageId: job.id,
                  finishedAt,
                  text,
                });
              }
            }
          }
        }
        answers.sort((a, b) => b.finishedAt - a.finishedAt);
        send(
          response,
          200,
          answers.slice(0, 50).map(({ text, ...answer }) => ({
            ...answer,
            preview: text
              .trimStart()
              .slice(0, 240)
              .replace(/[\uD800-\uDBFF]$/, '')
              .replace(/\s+/g, ' ')
              .trimEnd(),
          })),
        );
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 2 &&
        parts[0] === 'v1' &&
        parts[1] === 'projects'
      ) {
        send(
          response,
          200,
          projects.map(({ id, name }) => ({ id, name })),
        );
        return;
      }
      if (parts[0] !== 'v1' || parts[1] !== 'projects' || !parts[2]) {
        send(response, 404, { error: 'Resource not found.' });
        return;
      }
      const project = projects.find(({ id }) => id === parts[2]);
      if (!project) {
        send(response, 404, { error: 'Project not found.' });
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 4 &&
        parts[3] === 'remove'
      ) {
        if (!this.options.manageNotebook || !this.options.removeProject)
          throw new BridgeHttpError(403, 'Project removal is disabled.');
        const conversations = await this.options.chats.list(project.id);
        if (
          this.options.chats.isRunning(project.id) ||
          conversations.some(({ turns }) =>
            turns.some(({ jobs }) =>
              jobs.some(
                ({ status }) => status === 'queued' || status === 'running',
              ),
            ),
          )
        )
          throw new BridgeHttpError(
            409,
            'Stop or wait for responses before removing this project.',
          );
        await this.options.removeProject(project.id);
        send(response, 200, { id: project.id });
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[3] === 'models' &&
        this.options.runtime === 'codex'
      ) {
        const { models } = await this.modelCatalog(project);
        send(response, 200, { models });
        return;
      }
      if (
        parts.length === 4 &&
        ((request.method === 'GET' && parts[3] === 'workspace-file-identity') ||
          (request.method === 'POST' && parts[3] === 'workspace-move'))
      ) {
        if (!(await this.options.canWrite?.(project)))
          throw new BridgeHttpError(
            403,
            'File moves are disabled for this project.',
          );
        const path = url.searchParams.get('path');
        if (!visiblePath(path) || !path)
          throw new BridgeHttpError(400, 'Choose a visible project file.');
        if (request.method === 'GET') {
          try {
            send(response, 200, {
              identity: await fileIdentity(project.root, path),
            });
          } catch {
            throw new BridgeHttpError(404, 'File not found.');
          }
          return;
        }
        const body = await readJson(request);
        if (
          !body ||
          typeof body !== 'object' ||
          !('destination' in body) ||
          !visiblePath(body.destination) ||
          !body.destination ||
          !('identity' in body) ||
          !validInkRevision(body.identity)
        )
          throw new BridgeHttpError(
            400,
            'Choose a visible destination and a valid source identity.',
          );
        try {
          send(
            response,
            200,
            await moveFile(project.root, path, body.destination, body.identity),
          );
        } catch (error) {
          if (error instanceof WorkspaceMoveConflict)
            throw new BridgeHttpError(409, error.message);
          throw new BridgeHttpError(
            409,
            'Could not move the source within this project.',
          );
        }
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 4 &&
        parts[3] === 'workspace'
      ) {
        if (!(await this.options.canWrite?.(project)))
          throw new BridgeHttpError(
            403,
            'File and folder creation is disabled for this project.',
          );
        send(
          response,
          201,
          await createBridgeEntry(request, project.root, false),
        );
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 4 &&
        (parts[3] === 'workspace-file' || parts[3] === 'workspace-pdf')
      ) {
        if (!(await this.options.canWrite?.(project)))
          throw new BridgeHttpError(
            403,
            'File writes are disabled for this project.',
          );
        const path = url.searchParams.get('path');
        if (!visiblePath(path) || !path)
          throw new BridgeHttpError(400, 'Choose a visible project file.');
        if (parts[3] === 'workspace-file') {
          const body = await readJson(request, 24 * 1024 * 1024 + 1024);
          if (
            !body ||
            typeof body !== 'object' ||
            !('revision' in body) ||
            typeof body.revision !== 'string' ||
            !('text' in body) ||
            typeof body.text !== 'string'
          )
            throw new BridgeHttpError(
              400,
              'Enter valid text and a file revision.',
            );
          if (!(await this.options.canWrite?.(project)))
            throw new BridgeHttpError(
              403,
              'File writes are disabled for this project.',
            );
          const result = await saveFile(
            project.root,
            path,
            body.revision,
            body.text,
          ).catch(() => {
            throw new BridgeHttpError(400, 'Could not save this project file.');
          });
          if (result.status === 'conflict')
            throw new BridgeHttpError(
              409,
              'This file changed on Linux. Your draft was kept.',
            );
          send(response, 200, { revision: result.revision });
        } else {
          if (request.headers['content-type'] !== 'application/pdf')
            throw new BridgeHttpError(400, 'Upload a PDF document.');
          const bytes = await readBody(request, maxPDFBytes);
          if (!(await this.options.canWrite?.(project)))
            throw new BridgeHttpError(
              403,
              'File writes are disabled for this project.',
            );
          try {
            send(response, 201, await createPDF(project.root, path, bytes));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              throw new BridgeHttpError(
                409,
                'A file or folder with that name already exists.',
              );
            throw new BridgeHttpError(
              400,
              'Could not save a new PDF at this path.',
            );
          }
        }
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        (parts[3] === 'workspace' ||
          parts[3] === 'workspace-file' ||
          parts[3] === 'workspace-pdf' ||
          parts[3] === 'workspace-download')
      ) {
        const path = url.searchParams.get('path') ?? '';
        if (!visiblePath(path))
          throw new BridgeHttpError(404, 'File or folder not found.');
        try {
          if (parts[3] === 'workspace') {
            const entries = await listDirectory(project.root, path);
            send(
              response,
              200,
              entries.filter(({ name }) => !name.startsWith('.')),
            );
          } else if (
            parts[3] === 'workspace-pdf' ||
            parts[3] === 'workspace-download'
          ) {
            const isPDF = parts[3] === 'workspace-pdf';
            const bytes = isPDF
              ? await readPDF(project.root, path)
              : await downloadFile(project.root, path);
            const etag = isPDF
              ? '"' + createHash('sha256').update(bytes).digest('hex') + '"'
              : undefined;
            if (etag && request.headers['if-none-match'] === etag) {
              response.writeHead(304, {
                ETag: etag,
                'Cache-Control': 'no-store',
              });
              response.end();
              return;
            }
            response.writeHead(200, {
              ...(etag ? { ETag: etag } : {}),
              'Content-Type': isPDF
                ? 'application/pdf'
                : 'application/octet-stream',
              'Content-Length': bytes.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            response.end(bytes);
          } else {
            send(response, 200, await readFile(project.root, path));
          }
        } catch {
          throw new BridgeHttpError(
            404,
            parts[3] === 'workspace-pdf'
              ? 'PDF is unavailable. Project PDFs can be up to 32 MiB.'
              : parts[3] === 'workspace-download'
                ? 'Download is unavailable. Files can be up to 32 MiB.'
                : 'File or folder is unavailable. Previews support UTF-8 text up to 4 MiB.',
          );
        }
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[3] === 'conversations'
      ) {
        const conversations = await this.options.chats.list(project.id);
        send(
          response,
          200,
          conversations.map(({ id, title, source, turns }) => {
            let latest = 0;
            for (const turn of turns) {
              for (const job of turn.jobs) {
                for (const date of [
                  job.submittedAt,
                  job.startedAt,
                  job.finishedAt,
                ]) {
                  const time = date ? Date.parse(date) : NaN;
                  if (Number.isFinite(time)) latest = Math.max(latest, time);
                }
              }
            }
            return {
              id,
              title,
              ...(source ? { parentId: source.conversationId } : {}),
              ...(latest ? { lastActivity: latest / 1_000 } : {}),
            };
          }),
        );
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 4 &&
        parts[3] === 'conversations'
      ) {
        const body = await readJson(request);
        const id =
          body && typeof body === 'object' && 'id' in body
            ? body.id
            : undefined;
        if (
          typeof id !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            id,
          )
        )
          throw new BridgeHttpError(400, 'Invalid new chat ID.');
        const { title } = await this.options.chats.create(project.id, id);
        send(response, 200, { id, title });
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[3] === 'capabilities'
      ) {
        send(response, 200, {
          features: (await this.options.canWrite?.(project))
            ? [
                'workspaceCreate',
                'workspaceEdit',
                'workspaceSavePDF',
                'workspaceMove',
                ...(this.options.runtime === 'codex'
                  ? ['projectWriteRuns']
                  : []),
              ]
            : [],
        });
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[3] === 'skills' &&
        codex &&
        this.options.chats.supportsSkills()
      ) {
        try {
          send(response, 200, {
            skills: await this.options.chats.listSkills(project),
          });
        } catch {
          throw new BridgeHttpError(
            503,
            'The project skill catalog is unavailable.',
          );
        }
        return;
      }
      const conversations = await this.options.chats.list(project.id);
      if (parts[3] !== 'conversations' || !parts[4]) {
        send(response, 404, { error: 'Resource not found.' });
        return;
      }
      const conversation = conversations.find(({ id }) => id === parts[4]);
      if (!conversation) {
        send(response, 404, { error: 'Conversation not found.' });
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 6 &&
        parts[5] === 'delete'
      ) {
        if (!this.options.manageNotebook)
          throw new BridgeHttpError(403, 'Chat deletion is disabled.');
        try {
          const deleted = await this.options.chats.deleteChat(
            project.id,
            conversation.id,
          );
          send(response, 200, { deleted });
        } catch (error) {
          if (!(error instanceof ActiveChatDeletionError)) throw error;
          throw new BridgeHttpError(409, error.message);
        }
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 6 &&
        parts[5] === 'files'
      ) {
        const body = await readJson(request);
        if (!validChatFileReference(body))
          throw new BridgeHttpError(
            400,
            'Choose a visible project PDF or text file.',
          );
        const { path, page, line } = body;
        try {
          if (path.toLowerCase().endsWith('.pdf'))
            await readPDF(project.root, path);
          else await readFile(project.root, path);
        } catch {
          throw new BridgeHttpError(404, 'File not found.');
        }
        const files = await this.options.chats.linkChatFile(
          project.id,
          conversation.id,
          {
            path,
            ...(page === undefined ? {} : { page }),
            ...(line === undefined ? {} : { line }),
          },
        );
        if (!files)
          throw new BridgeHttpError(
            409,
            'This chat has too many linked files.',
          );
        send(response, 200, files);
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 6 &&
        parts[5] === 'rename'
      ) {
        const body = await readJson(request);
        const title =
          body &&
          typeof body === 'object' &&
          'title' in body &&
          typeof body.title === 'string'
            ? body.title.trim()
            : '';
        if (!title || title.length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title))
          throw new BridgeHttpError(
            400,
            'Enter a chat title of 1 to 120 characters on one line.',
          );
        const renamed = await this.options.chats.rename(
          project.id,
          conversation.id,
          title,
        );
        if (!renamed) throw new BridgeHttpError(404, 'Conversation not found.');
        send(response, 200, { id: renamed.id, title: renamed.title });
        return;
      }
      if (parts[5] === 'ink-pdf') {
        if (request.method === 'POST' && parts.length === 6) {
          if (request.headers['content-type'] !== 'application/pdf')
            throw new BridgeHttpError(400, 'Choose a PDF.');
          const pdf = await readBody(request, maxPDFBytes);
          if (
            pdf.subarray(0, 5).toString('ascii') !== '%PDF-' ||
            !pdf.subarray(-1024).includes(Buffer.from('%%EOF'))
          )
            throw new BridgeHttpError(400, 'Choose a complete PDF.');
          const revision = await this.options.chats.publishInkPDF(
            project.id,
            conversation.id,
            pdf,
          );
          send(response, 200, { revision });
          return;
        }
        if (
          request.method === 'GET' &&
          parts.length === 7 &&
          validInkRevision(parts[6])
        ) {
          try {
            const pdf = await this.options.chats.readInkPDF(
              project.id,
              conversation.id,
              parts[6],
            );
            response.writeHead(200, {
              'Content-Type': 'application/pdf',
              'Content-Length': pdf.length,
              'Cache-Control': 'no-store',
            });
            response.end(pdf);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            throw new BridgeHttpError(404, 'Chat PDF revision not found.');
          }
          return;
        }
        throw new BridgeHttpError(404, 'Resource not found.');
      }
      if (request.method === 'GET' && parts.length === 5) {
        const live = optIn
          ? await this.liveState(project, conversation)
          : undefined;
        send(response, 200, snapshot(conversation, conversations, live));
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 8 &&
        parts[5] === 'runs' &&
        (parts[7] === 'events' || parts[7] === 'context')
      ) {
        const turn = conversation.turns.find(({ jobs }) =>
          jobs.some(({ id }) => id === parts[6]),
        );
        const job = turn?.jobs.find(({ id }) => id === parts[6]);
        if (!turn || !job) {
          send(response, 404, { error: 'Run not found.' });
          return;
        }
        if (parts[7] === 'events') {
          this.streamRun(
            response,
            project.id,
            conversation.id,
            job.id,
            optIn ? project : undefined,
          );
        } else if (!job.input) {
          send(response, 404, { error: 'This run has no saved input record.' });
        } else {
          send(response, 200, {
            entries: (job.context ?? []).map(
              ({ question, answer, passage }) => ({
                question,
                ...(answer !== undefined ? { answer } : {}),
                ...(passage ? { quote: passage.quote } : {}),
              }),
            ),
            // The saved prompt is authoritative even when the message was edited later.
            input: job.input.initialText,
            usedBytes: job.input.usedBytes,
            limitBytes: job.input.limitBytes,
            omittedCount: job.input.omitted.length,
            hasImage: !!turn.imageId,
            model: job.effectiveSettings?.model,
          });
        }
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 8 &&
        parts[5] === 'messages' &&
        parts[7] === 'image'
      ) {
        const image = await this.options.chats.readImage(
          project.id,
          conversation.id,
          parts[6]!,
        );
        if (!image) {
          send(response, 404, { error: 'Image not found.' });
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': image.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(image);
        return;
      }
      if (
        request.method === 'GET' &&
        parts.length === 9 &&
        parts[5] === 'messages' &&
        parts[7] === 'revisions'
      ) {
        const saved = messageRevision(conversation, parts[6]!, parts[8]!);
        if (!saved) {
          send(response, 404, { error: 'Message revision not found.' });
          return;
        }
        send(response, 200, {
          id: saved.id,
          revisionId: saved.revision.id,
          role: saved.revision.author === 'user' ? 'user' : 'assistant',
          source: saved.revision.text,
        } satisfies BridgeMessage);
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 8 &&
        parts[5] === 'runs' &&
        parts[7] === 'stop'
      ) {
        const job = conversation.turns
          .flatMap(({ jobs }) => jobs)
          .find(
            ({ id, settings }) => id === parts[6] && settings?.projectWriteOnly,
          );
        if (!job)
          throw new BridgeHttpError(404, 'Write-enabled run not found.');
        try {
          if (job.status === 'queued' || job.status === 'running')
            await this.options.chats.stop(project.id, job.id);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== 'This job is no longer pending.'
          )
            throw error;
        }
        send(response, 200, { stopped: true });
        return;
      }
      if (
        codex &&
        request.method === 'POST' &&
        parts.length === 7 &&
        parts[5] === 'requests'
      ) {
        await this.answerLiveRequest(
          project,
          conversation,
          parts[6]!,
          await readJson(request),
        );
        send(response, 200, { answered: true });
        return;
      }
      if (
        codex &&
        request.method === 'POST' &&
        parts.length === 8 &&
        parts[5] === 'runs' &&
        parts[7] === 'steer'
      ) {
        const job = conversation.turns
          .flatMap(({ jobs }) => jobs)
          .find(({ id }) => id === parts[6]);
        if (!job) throw new BridgeHttpError(404, 'Run not found.');
        if (
          !remoteControlAllowed(
            job,
            (await this.options.canWrite?.(project)) === true,
          )
        )
          throw new BridgeHttpError(403, 'Steering is disabled for this run.');
        const body = await readJson(request);
        if (
          !body ||
          typeof body !== 'object' ||
          !('source' in body) ||
          typeof body.source !== 'string' ||
          !('requestId' in body) ||
          typeof body.requestId !== 'string' ||
          !identifier.test(body.requestId) ||
          !('expectedTurnId' in body) ||
          typeof body.expectedTurnId !== 'string' ||
          !identifier.test(body.expectedTurnId)
        )
          throw new BridgeHttpError(
            400,
            'Provide a message, request ID and expected turn ID.',
          );
        try {
          const status = await this.options.chats.steer(
            project.id,
            conversation.id,
            job.id,
            body.expectedTurnId,
            body.requestId,
            body.source,
            'skillIds' in body ? body.skillIds : undefined,
          );
          send(response, status === 'accepted' ? 200 : 409, { status });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          if (
            /Enter a question|selected skill|distinct skills/i.test(
              error.message,
            )
          )
            throw new BridgeHttpError(400, error.message);
          if (
            /request ID was already used|awaiting acknowledgment|message limit/.test(
              error.message,
            )
          )
            throw new BridgeHttpError(409, error.message);
          throw new BridgeHttpError(502, 'Codex did not acknowledge steering.');
        }
        return;
      }
      const projectWrite = parts.length === 7 && parts[6] === 'write';
      if (
        request.method === 'POST' &&
        parts[5] === 'runs' &&
        (parts.length === 6 || projectWrite)
      ) {
        if (
          projectWrite &&
          (this.options.runtime !== 'codex' ||
            !(await this.options.canWrite?.(project)))
        )
          throw new BridgeHttpError(
            403,
            'File edits are disabled for this project.',
          );
        if (
          !request.headers['content-type']
            ?.toLowerCase()
            .startsWith('application/json')
        ) {
          send(response, 400, {
            error: 'Content-Type must be application/json.',
          });
          return;
        }
        const body = await readJson(request, maxBodyBytes + maxImageBase64);
        if (
          typeof body !== 'object' ||
          body === null ||
          !('requestId' in body) ||
          typeof body.requestId !== 'string' ||
          !identifier.test(body.requestId) ||
          !('source' in body) ||
          typeof body.source !== 'string' ||
          !body.source.trim() ||
          body.source.length > 12_000
        ) {
          send(response, 400, {
            error:
              'Provide a valid requestId and nonempty source of at most 12,000 characters.',
          });
          return;
        }
        const image =
          'imageJPEG' in body ? readImageUpload(body.imageJPEG) : undefined;
        const inkPage = 'inkPage' in body ? body.inkPage : undefined;
        if (inkPage !== undefined && (!image || !validInkPage(inkPage)))
          throw new BridgeHttpError(
            400,
            'Drawing context needs a valid revision, page, and image.',
          );
        const skillIds = 'skillIds' in body ? body.skillIds : undefined;
        const queueNext = 'queueNext' in body ? body.queueNext : undefined;
        if (
          (skillIds !== undefined &&
            (!codex || !this.options.chats.supportsSkills())) ||
          (queueNext !== undefined &&
            (!codex || typeof queueNext !== 'boolean'))
        )
          throw new BridgeHttpError(
            400,
            'These live controls are unavailable or invalid.',
          );
        const model = 'model' in body ? body.model : undefined;
        const effort = 'effort' in body ? body.effort : undefined;
        if (
          (model !== undefined &&
            (!validSettingId(model) || this.options.runtime !== 'codex')) ||
          (effort !== undefined &&
            (model === undefined || !validSettingId(effort)))
        ) {
          throw new BridgeHttpError(
            400,
            'Select a supported model and thinking level.',
          );
        }
        const settings: RunSettings = {
          ...(projectWrite
            ? { harness: 'codex', mode: 'agent', projectWriteOnly: true }
            : { harness: this.options.runtime, mode: 'ask' }),
          ...(typeof model === 'string' ? { model } : {}),
          ...(typeof effort === 'string' ? { effort } : {}),
        };
        const replay = conversation.turns.some(
          ({ jobs }) => jobs[0]?.requestId === body.requestId,
        );
        if (settings.model && !replay) {
          const { models } = await this.modelCatalog(project);
          try {
            validateModelSelection(models, settings);
          } catch {
            throw new BridgeHttpError(
              400,
              'The selected model or thinking level is unavailable.',
            );
          }
        }
        try {
          const created = await this.options.chats.send(
            project,
            conversation.id,
            body.source,
            body.requestId,
            [],
            [],
            {
              lookupEnabled: false,
              settings,
              skillIds,
              queueNext,
            },
            image,
            inkPage === undefined
              ? undefined
              : { revision: inkPage.revision, page: inkPage.page },
          );
          const saved = (await this.options.chats.list(project.id)).find(
            ({ id }) => id === conversation.id,
          );
          const job = saved?.turns
            .flatMap((turn) => turn.jobs)
            .find((attempt) => attempt.requestId === body.requestId);
          if (!job) throw new Error('Could not read the accepted run.');
          const run = wireRun(
            job,
            optIn || queueNext !== undefined || skillIds !== undefined
              ? { projectWrite }
              : undefined,
          );
          send(response, created ? 202 : 200, run);
        } catch (error) {
          if (error instanceof MissingChatInkError) {
            throw new BridgeHttpError(404, error.message);
          }
          if (
            error instanceof Error &&
            error.message.includes('already used for different input')
          ) {
            send(response, 409, {
              error: 'This request ID was already used for different input.',
            });
          } else if (
            error instanceof Error &&
            /question of at most|Enter a question|selected skill|distinct skills/i.test(
              error.message,
            )
          ) {
            send(response, 400, { error: error.message });
          } else {
            throw error;
          }
        }
        return;
      }
      if (
        request.method === 'POST' &&
        parts.length === 6 &&
        parts[5] === 'discussions'
      ) {
        if (
          !request.headers['content-type']
            ?.toLowerCase()
            .startsWith('application/json')
        ) {
          send(response, 400, {
            error: 'Content-Type must be application/json.',
          });
          return;
        }
        const body = await readJson(request);
        if (
          typeof body !== 'object' ||
          body === null ||
          !('messageId' in body) ||
          typeof body.messageId !== 'string' ||
          !identifier.test(body.messageId) ||
          !('revisionId' in body) ||
          typeof body.revisionId !== 'string' ||
          !identifier.test(body.revisionId) ||
          !('startByte' in body) ||
          typeof body.startByte !== 'number' ||
          !Number.isSafeInteger(body.startByte) ||
          !('endByte' in body) ||
          typeof body.endByte !== 'number' ||
          !Number.isSafeInteger(body.endByte) ||
          body.startByte < 0 ||
          body.endByte <= body.startByte
        ) {
          send(response, 400, { error: 'Invalid discussion anchor.' });
          return;
        }
        const saved = messageRevision(
          conversation,
          body.messageId,
          body.revisionId,
        );
        if (!saved) {
          send(response, 404, { error: 'Message revision not found.' });
          return;
        }
        const start = byteOffsetToStringIndex(
          saved.revision.text,
          body.startByte,
        );
        const end = byteOffsetToStringIndex(saved.revision.text, body.endByte);
        if (start === undefined || end === undefined || end <= start) {
          send(response, 400, {
            error: 'Discussion offsets must select UTF-8 character boundaries.',
          });
          return;
        }
        const quote = saved.revision.text.slice(start, end);
        if (
          Buffer.byteLength(quote, 'utf8') !== body.endByte - body.startByte ||
          !quote.trim()
        ) {
          send(response, 400, {
            error:
              'The discussion range must select non-whitespace source text.',
          });
          return;
        }
        try {
          const result = await this.options.chats.createOrGetDiscussion(
            project.id,
            {
              conversationId: conversation.id,
              messageId: body.messageId,
              revisionId: body.revisionId,
              start,
              end,
              quote,
            },
          );
          const updatedConversations = await this.options.chats.list(
            project.id,
          );
          send(
            response,
            result.created ? 201 : 200,
            snapshot(result.conversation, updatedConversations),
          );
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes('not found in this project')
          ) {
            send(response, 404, { error: 'Conversation not found.' });
          } else if (
            error instanceof Error &&
            /selection|passage|revision/i.test(error.message)
          ) {
            send(response, 400, { error: 'Invalid discussion anchor.' });
          } else {
            throw error;
          }
        }
        return;
      }
      send(response, 404, { error: 'Resource not found.' });
    } catch (error) {
      if (!response.headersSent) {
        if (error instanceof BridgeHttpError)
          send(response, error.status, { error: error.message });
        else send(response, 500, { error: 'Bridge request failed.' });
      } else response.destroy();
    }
  }
}
