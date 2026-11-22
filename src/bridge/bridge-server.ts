import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Project } from '../shared/desktop-api.js';
import type { ChatService } from '../jobs/chat-service.js';
import { locateMessage, revisionsOf } from '../shared/message-history.js';
import type {
  ChatJob,
  Conversation,
  MessageRevision,
  Passage,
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
  readonly chats: ChatService;
  readonly runtime: 'demo' | 'codex';
}

interface BridgeMessage {
  id: string;
  revisionId: string;
  role: 'user' | 'assistant';
  source: string;
  imageId?: string;
}

interface BridgeRun {
  id: string;
  requestId: string;
  status: ChatJob['status'];
  error?: string;
  activity?: ChatJob['activity'];
}

function wireRun(job: ChatJob): BridgeRun {
  return {
    id: job.id,
    requestId: job.requestId ?? job.id,
    status: job.status,
    ...(job.activity ? { activity: job.activity } : {}),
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
      runs.push(wireRun(job));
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
    ...(conversation.source
      ? { source: wireAnchor(conversation.source, conversations) }
      : {}),
    discussions,
  };
}

async function readJson(
  request: IncomingMessage,
  limit = maxBodyBytes,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > limit)
      throw new BridgeHttpError(400, 'Request body is too large.');
    chunks.push(data);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks),
    );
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

  private streamRun(
    response: ServerResponse,
    projectId: string,
    chatId: string,
    runId: string,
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
        const turn = chats
          .find(({ id }) => id === chatId)
          ?.turns.find(({ jobs }) => jobs.some(({ id }) => id === runId));
        const job = turn?.jobs.find(({ id }) => id === runId);
        if (!turn || !job) {
          response.end();
          return;
        }
        const run = wireRun(job);
        const runKey = JSON.stringify(run);
        if (previous !== job.answer || previousRun !== runKey) {
          const reset =
            previous === undefined || !job.answer.startsWith(previous);
          const text = reset ? job.answer : job.answer.slice(previous?.length);
          response.write(
            'data: ' +
              JSON.stringify({ run, questionId: turn.id, reset, text }) +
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
          ],
        });
        return;
      }
      const projectIds = await this.options.token.projectIds();
      const projects = (await this.options.projects()).filter((project) =>
        projectIds.has(project.id),
      );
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
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[3] === 'conversations'
      ) {
        const conversations = await this.options.chats.list(project.id);
        send(
          response,
          200,
          conversations.map(({ id, title, source }) => ({
            id,
            title,
            ...(source ? { parentId: source.conversationId } : {}),
          })),
        );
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
      if (request.method === 'GET' && parts.length === 5) {
        send(response, 200, snapshot(conversation, conversations));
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
          this.streamRun(response, project.id, conversation.id, job.id);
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
        parts.length === 6 &&
        parts[5] === 'runs'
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
              settings: { harness: this.options.runtime, mode: 'ask' },
            },
            image,
          );
          const saved = (await this.options.chats.list(project.id)).find(
            ({ id }) => id === conversation.id,
          );
          const job = saved?.turns
            .flatMap((turn) => turn.jobs)
            .find((attempt) => attempt.requestId === body.requestId);
          if (!job) throw new Error('Could not read the accepted run.');
          const run = wireRun(job);
          send(response, created ? 202 : 200, run);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes('already used for different input')
          ) {
            send(response, 409, {
              error: 'This request ID was already used for different input.',
            });
          } else if (
            error instanceof Error &&
            /question of at most|Enter a question/.test(error.message)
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
