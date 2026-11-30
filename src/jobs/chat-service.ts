import { isDeepStrictEqual } from 'node:util';
import type { Buffer } from 'node:buffer';
import {
  copyFileExcerpt,
  MAX_CHAT_FILES,
  validFileExcerpt,
  validFileExcerpts,
  validFileSource,
} from '../shared/file-excerpt.js';
import { createHash, randomUUID } from 'node:crypto';
import { contextBefore } from '../notebook/chat-context.js';
import {
  addNote,
  checkText,
  discuss,
  findChat,
  revise,
  resolvePassage,
  validAddress,
} from '../notebook/discussions.js';
import { isAvailable } from '../projects/project-registry.js';
import type { NotebookStore } from '../notebook/notebook-store.js';
import {
  MAX_LOOKUP_QUERY,
  MAX_NOTEBOOK_LOOKUPS,
  notebookMatches,
} from '../notebook/lookup.js';
import { prepareContext } from '../notebook/prepare-context.js';
import { redactActivity } from '../runtime/codex/activity.js';
import type {
  ChatRequest,
  ChatRuntime,
  RuntimeControls,
} from '../runtime/chat-runtime.js';
import type { Project } from '../shared/desktop-api.js';
import type {
  ChatInkPage,
  ChatFileReference,
  ApprovalRequest,
  QuestionRequest,
  ChatJob,
  ChatTurn,
  ContextOptions,
  ContextPreview,
  HarnessCatalog,
  RunSettings,
  MessageAddress,
  Passage,
  Conversation,
  FileNote,
} from '../shared/notebook-api.js';

import { validRunSettings } from '../shared/run-settings.js';

interface ActiveJob {
  id?: string;
  chatId?: string;
  steer?: Parameters<NonNullable<RuntimeControls['steering']>>[0];
  steeringPending?: Promise<'accepted' | 'ended'>;
  readonly questions: Map<
    string,
    {
      request: QuestionRequest;
      resolve: (answers: Record<string, string> | null) => void;
    }
  >;
  readonly controller: AbortController;
  readonly approvals: Map<
    string,
    { request: ApprovalRequest; resolve: (accept: boolean) => void }
  >;
}

function attempts(chats: Conversation[]) {
  return chats.flatMap((chat) =>
    chat.turns.flatMap((turn) => turn.jobs.map((job) => ({ chat, turn, job }))),
  );
}

function nextQueueOrder(chats: Conversation[]): number {
  return (
    attempts(chats).reduce(
      (order, { job }) => Math.max(order, job.queueOrder ?? 0),
      0,
    ) + 1
  );
}

function checkDraft(
  projectId: string,
  question: unknown,
  excerpts: unknown,
  passages: unknown,
) {
  if (
    typeof question !== 'string' ||
    !question.trim() ||
    question.length > 12_000
  )
    throw new Error('Enter a question of at most 12,000 characters.');
  if (
    !validFileExcerpts(excerpts) ||
    excerpts.some((excerpt) => excerpt.projectId !== projectId)
  )
    throw new Error('Invalid file excerpt for this project.');
  if (!Array.isArray(passages) || passages.length > 5)
    throw new Error('Attach up to five chat passages.');
  return {
    question,
    excerpts: excerpts.map(copyFileExcerpt),
    passages: passages as unknown[],
  };
}

function resolveQuotes(
  chats: Conversation[],
  projectId: string,
  passages: unknown[],
): Passage[] {
  return passages.map((passage) => {
    if (!validAddress(passage)) throw new Error('Invalid passage address.');
    return resolvePassage(
      findChat(chats, projectId, passage.conversationId),
      passage as Passage,
    ).source;
  });
}

function previewId(
  cwd: string,
  prepared: ReturnType<typeof prepareContext>,
  settings?: RunSettings,
  skillIds?: string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([cwd, prepared, settings, skillIds]))
    .digest('hex');
}

export class ActiveChatDeletionError extends Error {}
export class MissingChatInkError extends Error {}

export class ChatService {
  private readonly active = new Map<string, ActiveJob>();
  private closing = false;
  private readonly listeners = new Set<(projectId: string) => void>();

  constructor(
    private readonly notebook: NotebookStore,
    private readonly runtime: ChatRuntime,
    private readonly changed: (projectId: string) => void,
    private readonly runtimeMode: 'demo' | 'codex' = 'demo',
  ) {}

  subscribe(listener: (projectId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyChanged(projectId: string): void {
    for (const listener of this.listeners) listener(projectId);
    this.changed(projectId);
  }

  list(projectId: string): Promise<Conversation[]> {
    return this.notebook.list(projectId);
  }

  async readImage(
    projectId: string,
    chatId: string,
    messageId: string,
  ): Promise<Buffer | undefined> {
    const chat = (await this.notebook.list(projectId)).find(
      ({ id }) => id === chatId,
    );
    const imageId = chat?.turns.find(({ id }) => id === messageId)?.imageId;
    if (imageId) return this.notebook.readImage(imageId);
  }

  async deleteChat(projectId: string, chatId: string): Promise<string[]> {
    const { deleted, images } = await this.notebook.change((chats) => {
      findChat(chats, projectId, chatId);
      const ids = new Set([chatId]);
      let added: boolean;
      do {
        added = false;
        for (const chat of chats) {
          if (
            chat.projectId === projectId &&
            chat.source &&
            ids.has(chat.source.conversationId) &&
            !ids.has(chat.id)
          ) {
            ids.add(chat.id);
            added = true;
          }
        }
      } while (added);
      const removed = chats.filter(
        (chat) => chat.projectId === projectId && ids.has(chat.id),
      );
      if (
        attempts(removed).some(
          ({ job }) => job.status === 'queued' || job.status === 'running',
        )
      )
        throw new ActiveChatDeletionError(
          'Stop or wait for responses in this chat and its discussions before deleting it.',
        );
      for (let index = chats.length - 1; index >= 0; index--) {
        if (chats[index]!.projectId === projectId && ids.has(chats[index]!.id))
          chats.splice(index, 1);
      }
      return {
        deleted: [...ids],
        images: removed.flatMap(({ turns }) =>
          turns.flatMap(({ imageId }) => (imageId ? [imageId] : [])),
        ),
      };
    });
    if (images.length) {
      await this.notebook.pruneImages(images).catch((error: unknown) => {
        console.error('Could not clean up deleted chat images:', error);
      });
    }
    this.notifyChanged(projectId);
    return deleted;
  }

  async create(projectId: string, requestedId?: string): Promise<Conversation> {
    const result = await this.notebook.change((chats) => {
      const existing =
        requestedId &&
        chats.find(
          (chat) => chat.projectId === projectId && chat.id === requestedId,
        );
      if (existing) return { chat: existing, created: false };
      const chat: Conversation = {
        id: requestedId ?? randomUUID(),
        projectId,
        title: 'New chat',
        turns: [],
      };
      chats.push(chat);
      return { chat, created: true };
    });
    if (requestedId && result.created) this.notifyChanged(projectId);
    return result.chat;
  }

  async rename(
    projectId: string,
    chatId: string,
    title: string,
  ): Promise<Conversation | undefined> {
    const chat = await this.notebook.change((chats) => {
      const existing = chats.find(
        ({ id, projectId: owner }) => id === chatId && owner === projectId,
      );
      if (!existing) return;
      existing.title = title;
      existing.customTitle = true;
      return existing;
    });
    if (chat) this.notifyChanged(projectId);
    return chat;
  }

  async publishInkPDF(
    projectId: string,
    chatId: string,
    bytes: Buffer,
  ): Promise<string> {
    const revision = createHash('sha256').update(bytes).digest('hex');
    await this.notebook.change(async (chats) => {
      const chat = findChat(chats, projectId, chatId);
      await this.notebook.saveInkPDF(projectId, chatId, revision, bytes);
      chat.inkPDFRevision = revision;
    });
    return revision;
  }

  readInkPDF(
    projectId: string,
    chatId: string,
    revision: string,
  ): Promise<Buffer> {
    return this.notebook.readInkPDF(projectId, chatId, revision);
  }

  async linkChatFile(
    projectId: string,
    chatId: string,
    reference: ChatFileReference,
  ): Promise<ChatFileReference[] | undefined> {
    const files = await this.notebook.change((chats) => {
      const chat = findChat(chats, projectId, chatId);
      const files = chat.files ?? [];
      if (files.some((item) => isDeepStrictEqual(item, reference)))
        return files;
      if (files.length >= MAX_CHAT_FILES) return;
      chat.files = [...files, reference];
      return chat.files;
    });
    if (files) this.notifyChanged(projectId);
    return files;
  }

  async createFileChat(
    projectId: string,
    source: unknown,
  ): Promise<Conversation> {
    if (
      !validFileSource(source) ||
      (source.excerpt && source.excerpt.projectId !== projectId)
    )
      throw new Error('Invalid file source for this project.');
    const { path, excerpt } = source;
    const chat = await this.notebook.change((chats) => {
      const created: Conversation = {
        id: randomUUID(),
        projectId,
        title: path.split('/').at(-1)!,
        turns: [],
        fileSource: {
          path,
          ...(excerpt ? { excerpt: copyFileExcerpt(excerpt) } : {}),
        },
      };
      chats.push(created);
      return created;
    });
    this.notifyChanged(projectId);
    return chat;
  }

  listFileNotes(projectId: string): Promise<FileNote[]> {
    return this.notebook.listFileNotes(projectId);
  }

  async addFileNote(
    projectId: string,
    excerpt: unknown,
    text: unknown,
  ): Promise<void> {
    checkText(text);
    if (!validFileExcerpt(excerpt) || excerpt.projectId !== projectId)
      throw new Error('Invalid file excerpt for this project.');
    await this.notebook.change((_chats, notes) => {
      notes.push({ id: randomUUID(), excerpt: copyFileExcerpt(excerpt), text });
    });
    this.notifyChanged(projectId);
  }

  async reviseMessage(
    projectId: string,
    address: MessageAddress,
    text: string,
  ): Promise<void> {
    if (!validAddress(address)) throw new Error('Invalid message address.');
    await this.notebook.change((chats) =>
      revise(findChat(chats, projectId, address.conversationId), address, text),
    );
    this.notifyChanged(projectId);
  }

  async addMessageNote(
    projectId: string,
    address: MessageAddress,
    text: string,
    passage?: Passage,
  ): Promise<void> {
    if (!validAddress(address)) throw new Error('Invalid message address.');
    await this.notebook.change((chats) =>
      addNote(
        findChat(chats, projectId, address.conversationId),
        address,
        text,
        passage,
      ),
    );
    this.notifyChanged(projectId);
  }

  async createDiscussion(
    projectId: string,
    passage: Passage,
  ): Promise<Conversation> {
    if (!validAddress(passage)) throw new Error('Invalid passage address.');
    const discussion = await this.notebook.change((chats) => {
      const branch = discuss(
        findChat(chats, projectId, passage.conversationId),
        passage,
      );
      chats.push(branch);
      return branch;
    });
    this.notifyChanged(projectId);
    return discussion;
  }

  async createOrGetDiscussion(
    projectId: string,
    passage: Passage,
  ): Promise<{ conversation: Conversation; created: boolean }> {
    if (!validAddress(passage)) throw new Error('Invalid passage address.');
    const result = await this.notebook.change((chats) => {
      const parent = findChat(chats, projectId, passage.conversationId);
      const resolved = resolvePassage(parent, passage);
      const existing = chats.find((chat) => {
        const source = chat.source;
        return (
          chat.projectId === projectId &&
          source?.conversationId === resolved.source.conversationId &&
          source.messageId === resolved.source.messageId &&
          source.revisionId === resolved.source.revisionId &&
          source.start === resolved.source.start &&
          source.end === resolved.source.end &&
          source.quote === resolved.source.quote
        );
      });
      if (existing) return { conversation: existing, created: false };
      const conversation = discuss(parent, resolved.source);
      chats.push(conversation);
      return { conversation, created: true };
    });
    if (result.created) this.notifyChanged(projectId);
    return result;
  }

  isRunning(projectId: string): boolean {
    return this.active.has(projectId);
  }

  integrationInventory(project: Project) {
    if (!this.runtime.integrationInventory)
      throw new Error('Integration inventory requires Codex.');
    return this.runtime.integrationInventory(project.root);
  }

  supportsSkills(): boolean {
    return !!this.runtime.listSkills;
  }

  async listSkills(project: Project) {
    return this.runtime.listSkills?.(project.root) ?? [];
  }

  private skillIds(value: unknown): string[] {
    if (value === undefined || (Array.isArray(value) && value.length === 0))
      return [];
    if (
      !this.supportsSkills() ||
      !Array.isArray(value) ||
      value.length > 5 ||
      value.some(
        (id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id),
      ) ||
      new Set(value).size !== value.length
    )
      throw new Error(
        'Select up to five distinct skills from the project catalog.',
      );
    return [...value];
  }

  async steer(
    projectId: string,
    chatId: string,
    jobId: string,
    turnId: string,
    id: string,
    text: string,
    rawSkills?: unknown,
  ): Promise<'accepted' | 'ended'> {
    if (
      [chatId, jobId, turnId, id].some(
        (value) => typeof value !== 'string' || !value || value.length > 128,
      )
    )
      throw new Error('Invalid steering address or request ID.');
    const { question } = checkDraft(projectId, text, [], []);
    const skillIds = this.skillIds(rawSkills);
    const message = { id, text: question, skillIds };
    const run = async () => {
      const chat = findChat(
        await this.notebook.list(projectId),
        projectId,
        chatId,
      );
      const job = chat.turns
        .flatMap(({ jobs }) => jobs)
        .find(({ id }) => id === jobId);
      if (!job || job.turnId !== turnId) return 'ended' as const;
      const previous = job.steering?.find((item) => item.id === id);
      if (previous) {
        if (!isDeepStrictEqual(previous, message))
          throw new Error(
            'This request ID was already used for different input.',
          );
        return 'accepted' as const;
      }
      const active = this.active.get(projectId);
      if (
        active?.id !== jobId ||
        active.chatId !== chatId ||
        !active.steer ||
        job.status !== 'running' ||
        active.controller.signal.aborted
      )
        return 'ended' as const;
      if ((job.steering?.length ?? 0) >= 20)
        throw new Error('This run reached its steering message limit.');
      if ((await active.steer(turnId, id, question, skillIds)) === 'ended')
        return 'ended' as const;
      await this.notebook.change((chats) => {
        const saved = findChat(chats, projectId, chatId)
          .turns.flatMap(({ jobs }) => jobs)
          .find(({ id }) => id === jobId);
        if (!saved) throw new Error('Saved chat response is missing.');
        (saved.steering ??= []).push(message);
      });
      this.notifyChanged(projectId);
      return 'accepted' as const;
    };
    const active = this.active.get(projectId);
    if (active?.id !== jobId || active.chatId !== chatId) return run();
    if (active.steeringPending)
      throw new Error('A steering message is awaiting acknowledgment.');
    const pending = run();
    active.steeringPending = pending;
    try {
      return await pending;
    } finally {
      if (active.steeringPending === pending)
        active.steeringPending = undefined;
    }
  }

  async harnessCatalog(cwd: string): Promise<HarnessCatalog> {
    const models = this.runtime.listModels
      ? await this.runtime.listModels(cwd)
      : [];
    if (this.runtime.listModels && !models.length)
      throw new Error(
        'Codex did not advertise any text models. Check the CLI sign-in and refresh the catalog.',
      );
    return {
      harness: this.runtimeMode,
      modes: this.runtimeMode === 'codex' ? ['ask', 'agent'] : ['ask'],
      models,
      supportsNotebookLookup: this.supportsNotebookLookup(),
    };
  }

  private runSettings(value: unknown): RunSettings | undefined {
    if (value === undefined) return;
    if (!validRunSettings(value) || value.harness !== this.runtimeMode)
      throw new Error('The requested harness or run settings are unavailable.');
    const { harness, mode, projectWriteOnly, model, effort } = value;
    return {
      harness,
      mode,
      ...(projectWriteOnly ? { projectWriteOnly } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  supportsNotebookLookup(): boolean {
    return this.runtime.supportsNotebookLookup === true;
  }

  private defaultSettings(): RunSettings {
    return {
      harness: this.runtimeMode,
      mode: this.runtimeMode === 'codex' ? 'agent' : 'ask',
    };
  }

  private contextOptions(
    value: unknown,
  ): ContextOptions & { settings: RunSettings; skillIds: string[] } {
    if (!value || typeof value !== 'object')
      throw new Error('Invalid context settings.');
    const options = value as ContextOptions;
    if (
      typeof options.lookupEnabled !== 'boolean' ||
      (options.queueNext !== undefined &&
        typeof options.queueNext !== 'boolean') ||
      (options.queueNext && options.previewId !== undefined) ||
      (options.previewId !== undefined &&
        (typeof options.previewId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(options.previewId)))
    )
      throw new Error('Invalid context settings.');
    if (options.lookupEnabled && !this.supportsNotebookLookup())
      throw new Error('This harness does not support notebook lookup.');
    return {
      lookupEnabled: options.lookupEnabled,
      skillIds: this.skillIds(options.skillIds),
      queueNext: options.queueNext,
      previewId: options.previewId,
      settings: this.runSettings(options.settings) ?? this.defaultSettings(),
    };
  }

  async preview(
    project: Project,
    conversationId: string,
    question: unknown,
    excerpts: unknown,
    passages: unknown,
    rawOptions: unknown,
  ): Promise<ContextPreview> {
    const options = this.contextOptions(rawOptions);
    const draft = checkDraft(project.id, question, excerpts, passages);
    const chats = await this.notebook.list(project.id);
    const chat = findChat(chats, project.id, conversationId);
    const savedPassages = resolveQuotes(chats, project.id, draft.passages);
    const prepared = prepareContext(
      {
        question: draft.question,
        excerpts: draft.excerpts,
        context: contextBefore(chat),
        passages: savedPassages.length ? savedPassages : undefined,
        fileSource: chat.fileSource,
      },
      options.lookupEnabled,
      this.runtime.inputLimitBytes,
    );
    return {
      ...prepared.input,
      context: prepared.context,
      cwd: project.root,
      previewId: previewId(
        project.root,
        prepared,
        options.settings,
        options.skillIds,
      ),
      settings: options.settings,
    };
  }

  async send(
    project: Project,
    conversationId: string,
    question: string,
    requestId: string,
    excerpts: unknown = [],
    passages: unknown = [],
    rawOptions: unknown = { lookupEnabled: false },
    image?: Buffer,
    inkPage?: ChatInkPage,
  ): Promise<boolean> {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128)
      throw new Error('Invalid request ID.');
    const options = this.contextOptions(rawOptions);
    const draft = checkDraft(project.id, question, excerpts, passages);
    const savedExcerpts = draft.excerpts;
    const imageId = image
      ? createHash('sha256').update(image).digest('hex')
      : undefined;
    if (options.skillIds.length) {
      const chat = findChat(
        await this.notebook.list(project.id),
        project.id,
        conversationId,
      );
      // Catalog discovery can start a process. Keep it outside the storage mutation
      // so that activity from the running job can keep flowing during a queued send.
      if (!chat.turns.some(({ jobs }) => jobs[0]?.requestId === requestId)) {
        const available = await this.listSkills(project);
        if (
          options.skillIds.some(
            (id) =>
              !available.some((skill) => skill.id === id && skill.enabled),
          )
        )
          throw new Error('A selected skill is unavailable in this project.');
      }
    }
    const created = await this.notebook.change(async (chats) => {
      const chat = findChat(chats, project.id, conversationId);
      const savedPassages = resolveQuotes(chats, project.id, draft.passages);
      const existing = chat.turns.find(
        (turn) => turn.jobs[0]?.requestId === requestId,
      );
      if (existing) {
        if (
          existing.question !== question ||
          existing.imageId !== imageId ||
          !isDeepStrictEqual(existing.inkPage, inkPage) ||
          !isDeepStrictEqual(
            existing.jobs[0]?.skillIds ?? [],
            options.skillIds,
          ) ||
          !!existing.jobs[0]?.queueNext !== !!options.queueNext ||
          !isDeepStrictEqual(existing.excerpts ?? [], savedExcerpts) ||
          !isDeepStrictEqual(existing.passages ?? [], savedPassages) ||
          (existing.jobs[0]?.input?.lookupEnabled ?? false) !==
            options.lookupEnabled ||
          !isDeepStrictEqual(
            existing.jobs[0]?.settings ?? this.defaultSettings(),
            options.settings,
          )
        )
          throw new Error(
            'This request ID was already used for different input.',
          );
        return false;
      }
      if (
        inkPage &&
        !(await this.notebook.hasInkPDF(
          project.id,
          conversationId,
          inkPage.revision,
        ))
      )
        throw new MissingChatInkError(
          'This drawing revision is unavailable in the chat.',
        );
      const prepared = prepareContext(
        {
          question,
          context: contextBefore(chat),
          excerpts: savedExcerpts,
          passages: savedPassages.length ? savedPassages : undefined,
          fileSource: chat.fileSource,
        },
        options.lookupEnabled,
        this.runtime.inputLimitBytes,
      );
      if (
        options.previewId &&
        options.previewId !==
          previewId(project.root, prepared, options.settings, options.skillIds)
      )
        throw new Error(
          'The input changed after the preview. Review the refreshed context and send again.',
        );
      if (!chat.turns.length && !chat.source && !chat.customTitle)
        chat.title = question.trim().split(/\s+/).join(' ').slice(0, 60);
      if (image && imageId) await this.notebook.saveImage(imageId, image);
      chat.turns.push({
        id: randomUUID(),
        question,
        ...(imageId ? { imageId } : {}),
        ...(inkPage ? { inkPage } : {}),
        ...(savedExcerpts.length ? { excerpts: savedExcerpts } : {}),
        ...(savedPassages.length ? { passages: savedPassages } : {}),
        jobs: [
          {
            id: randomUUID(),
            cwd: project.root,
            status: 'queued',
            runtime: this.runtimeMode,
            answer: '',
            requestId,
            queueOrder: nextQueueOrder(chats),
            context: prepared.context,
            input: prepared.input,
            settings: options.settings,
            ...(options.skillIds.length ? { skillIds: options.skillIds } : {}),
            ...(options.queueNext ? { queueNext: true } : {}),
          },
        ],
      });
      return true;
    });
    this.start(project.id);
    return created;
  }

  async retry(
    project: Project,
    chatId: string,
    jobId: string,
    confirmRelink: boolean,
    rawSettings?: unknown,
  ): Promise<void> {
    const overrides = this.runSettings(rawSettings);
    await this.notebook.change((chats) => {
      const chat = findChat(chats, project.id, chatId);
      const index = chat.turns.findIndex(
        (turn) => turn.jobs.at(-1)?.id === jobId,
      );
      const turn = chat.turns[index];
      const original = turn?.jobs.at(-1);
      if (
        !turn ||
        !original ||
        !['failed', 'interrupted'].includes(original.status)
      ) {
        throw new Error(
          'Only the latest failed or interrupted attempt for a question can be retried.',
        );
      }
      if (project.root !== original.cwd && confirmRelink !== true) {
        throw new Error('Confirm the new project folder before retrying.');
      }
      if (original.input?.lookupEnabled && !this.supportsNotebookLookup())
        throw new Error(
          'This harness no longer supports the saved notebook lookup setting.',
        );
      if (
        !overrides &&
        original.runtime &&
        original.runtime !== this.runtimeMode
      )
        throw new Error(
          'The saved harness is unavailable. Choose available settings and start a new run.',
        );
      const saved =
        overrides ??
        this.runSettings(original.settings) ??
        this.defaultSettings();
      const model =
        saved.model ??
        (overrides ? undefined : original.effectiveSettings?.model);
      const effort =
        saved.effort ??
        (overrides ? undefined : original.effectiveSettings?.effort);
      const settings = model
        ? { ...saved, model, ...(effort ? { effort } : {}) }
        : saved;
      const savedContext = original.context ?? contextBefore(chat, index);
      const prepared = original.input
        ? { context: savedContext, input: original.input }
        : prepareContext(
            {
              question: turn.question,
              context: savedContext,
              excerpts: turn.excerpts,
              passages: turn.passages,
              fileSource: chat.fileSource,
            },
            false,
            this.runtime.inputLimitBytes,
          );
      turn.jobs.push({
        id: randomUUID(),
        cwd: project.root,
        status: 'queued',
        runtime: this.runtimeMode,
        answer: '',
        retryOf: original.id,
        skillIds: original.skillIds,
        queueOrder: nextQueueOrder(chats),
        context: prepared.context,
        input: prepared.input,
        settings,
      });
    });
    this.start(project.id);
  }

  async stop(projectId: string, jobId: string): Promise<void> {
    const stopActive = () => {
      const active = this.active.get(projectId);
      if (active?.id !== jobId) return false;
      active.controller.abort();
      this.clearApprovals(active);
      this.notifyChanged(projectId);
      return true;
    };
    if (stopActive()) return;
    const promoted = await this.notebook.change((chats) => {
      const entry = attempts(
        chats.filter((chat) => chat.projectId === projectId),
      ).find(({ job }) => job.id === jobId);
      if (entry?.job.status === 'running') return true;
      if (entry?.job.status !== 'queued')
        throw new Error('This job is no longer pending.');
      entry.job.status = 'interrupted';
      entry.job.finishedAt = new Date().toISOString();
      return false;
    });
    if (promoted) stopActive();
    else this.notifyChanged(projectId);
  }

  listApprovals(projectId: string): ApprovalRequest[] {
    return [...(this.active.get(projectId)?.approvals.values() ?? [])].map(
      ({ request }) => request,
    );
  }

  decideApproval(
    projectId: string,
    id: string,
    accept: boolean,
    chatId?: string,
  ): void {
    if (typeof accept !== 'boolean')
      throw new Error('Invalid approval decision.');
    const active = this.active.get(projectId);
    const approval = active?.approvals.get(id);
    if (
      !active ||
      !approval ||
      (chatId !== undefined && approval.request.chatId !== chatId)
    )
      throw new Error(
        'This approval request is no longer pending in the selected project.',
      );
    active.approvals.delete(id);
    approval.resolve(accept);
    this.notifyChanged(projectId);
  }

  listQuestions(projectId: string): QuestionRequest[] {
    return [...(this.active.get(projectId)?.questions.values() ?? [])].map(
      ({ request }) => request,
    );
  }

  answerQuestions(
    projectId: string,
    chatId: string,
    id: string,
    value: unknown,
  ): void {
    const active = this.active.get(projectId);
    const pending = active?.questions.get(id);
    if (!active || !pending || pending.request.chatId !== chatId)
      throw new Error(
        'This question is no longer pending in the selected chat.',
      );
    let answers: Record<string, string> | null = null;
    if (value !== null) {
      const questions = pending.request.questions;
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).length !== questions.length
      )
        throw new Error('Answer each question or dismiss the request.');
      answers = Object.fromEntries(
        questions.map((question) => {
          const answer = Object.hasOwn(value, question.id)
            ? (value as Record<string, unknown>)[question.id]
            : undefined;
          if (
            typeof answer !== 'string' ||
            !answer.trim() ||
            answer.length > 4_000 ||
            (!question.allowOther &&
              !question.options.some(({ label }) => label === answer))
          )
            throw new Error(
              'Choose an offered option or enter a valid answer where allowed.',
            );
          return [question.id, answer];
        }),
      );
    }
    active.questions.delete(id);
    pending.resolve(answers);
    this.notifyChanged(projectId);
  }

  close(): void {
    this.closing = true;
    for (const active of this.active.values()) {
      active.controller.abort();
      this.clearApprovals(active);
    }
  }

  private clearApprovals(active: ActiveJob): void {
    for (const approval of active.approvals.values()) approval.resolve(false);
    active.approvals.clear();
    for (const question of active.questions.values()) question.resolve(null);
    active.questions.clear();
  }

  private start(projectId: string): void {
    this.notifyChanged(projectId);
    if (this.active.has(projectId) || this.closing) return;
    const active: ActiveJob = {
      controller: new AbortController(),
      approvals: new Map(),
      questions: new Map(),
    };
    this.active.set(projectId, active);
    void this.drain(projectId, active).catch((error: unknown) =>
      console.error('Could not process the project queue:', error),
    );
  }

  private async drain(projectId: string, active: ActiveJob): Promise<void> {
    let drained = false;
    try {
      while (!this.closing) {
        const queued = attempts(await this.notebook.list(projectId))
          .filter(({ job }) => job.status === 'queued')
          .sort((a, b) => (a.job.queueOrder ?? 0) - (b.job.queueOrder ?? 0))[0];
        if (!queued) {
          drained = true;
          return;
        }
        const { chat, turn, job } = queued;
        const started = await this.notebook.change((chats) => {
          const liveChat = findChat(chats, projectId, chat.id);
          const index = liveChat.turns.findIndex((item) => item.id === turn.id);
          const live = liveChat.turns[index]?.jobs.find(
            (item) => item.id === job.id,
          );
          if (live?.status !== 'queued') return;
          if (live.queueNext) {
            const prepared = prepareContext(
              {
                question: turn.question,
                context: contextBefore(liveChat, index),
                excerpts: turn.excerpts,
                passages: turn.passages,
                fileSource: liveChat.fileSource,
              },
              live.input?.lookupEnabled ?? false,
              this.runtime.inputLimitBytes,
            );
            live.context = prepared.context;
            live.input = prepared.input;
          }
          live.status = 'running';
          live.startedAt = new Date().toISOString();
          active.id = job.id;
          active.chatId = chat.id;
          return live;
        });
        if (!started) continue;
        await this.run(projectId, active, chat, turn, started);
        active = {
          controller: new AbortController(),
          approvals: new Map(),
          questions: new Map(),
        };
        this.active.set(projectId, active);
      }
    } finally {
      this.active.delete(projectId);
      this.notifyChanged(projectId);
      if (
        drained &&
        !this.closing &&
        attempts(await this.notebook.list(projectId)).some(
          ({ job }) => job.status === 'queued',
        )
      ) {
        this.start(projectId);
      }
    }
  }

  private async run(
    projectId: string,
    active: ActiveJob,
    chat: Conversation,
    turn: ChatTurn,
    job: ChatJob,
  ): Promise<void> {
    const request: ChatRequest = {
      projectId,
      conversationId: chat.id,
      question: turn.question,
      cwd: job.cwd,
      ...(job.skillIds?.length ? { skillIds: job.skillIds } : {}),
      context: job.context ?? [],
      ...(turn.excerpts?.length ? { excerpts: turn.excerpts } : {}),
      ...(turn.passages?.length ? { passages: turn.passages } : {}),
      ...(turn.imageId
        ? { imagePath: this.notebook.imagePath(turn.imageId) }
        : {}),
      ...(chat.fileSource ? { fileSource: chat.fileSource } : {}),
    };
    const update = async (apply: (entry: ChatJob) => void) => {
      await this.notebook.change((chats) => {
        const entry = findChat(chats, projectId, chat.id)
          .turns.find((item) => item.id === turn.id)
          ?.jobs.find((item) => item.id === job.id);
        if (!entry) throw new Error('Saved chat response is missing.');
        apply(entry);
      });
      this.notifyChanged(projectId);
    };
    const { signal } = active.controller;
    let lookupCount = 0;
    let rawSummary = '';
    try {
      this.notifyChanged(projectId);
      if (job.settings?.projectWriteOnly && !(await isAvailable(job.cwd)))
        throw new Error('The project folder is no longer available.');
      for await (const chunk of this.runtime.stream(request, {
        signal,
        initialInput: job.input?.initialText,
        settings: job.settings ?? this.defaultSettings(),
        ...(job.input?.lookupEnabled && this.supportsNotebookLookup()
          ? {
              lookupNotebook: async (rawQuery: string) => {
                signal.throwIfAborted();
                const query = rawQuery.trim();
                if (!query || query.length > MAX_LOOKUP_QUERY)
                  throw new Error(
                    'Enter a notebook query of at most 160 characters.',
                  );
                if (lookupCount >= MAX_NOTEBOOK_LOOKUPS)
                  throw new Error(
                    'This run reached its notebook lookup limit.',
                  );
                lookupCount++;
                const matches = notebookMatches(
                  await this.notebook.list(projectId),
                  query,
                  turn.id,
                );
                signal.throwIfAborted();
                await update((entry) =>
                  (entry.lookups ??= []).push({ query, matches }),
                );
                signal.throwIfAborted();
                return matches;
              },
            }
          : {}),
        report: (event) =>
          update((entry) => {
            const activity = (entry.activity ??= {});
            if ('step' in event) {
              const steps = (activity.steps ??= []);
              steps.push(event.step);
              if (steps.length > 30) steps.shift();
            } else if ('summaryDelta' in event) {
              rawSummary = (rawSummary + event.summaryDelta).slice(0, 9_000);
              activity.summary = redactActivity(rawSummary, 8_000);
            } else if ('summary' in event) {
              activity.summary = event.summary;
            } else if ('usage' in event) {
              activity.usage = event.usage;
            } else if ('plan' in event) {
              activity.plan = event.plan;
            } else if ('diff' in event) {
              activity.diff = event.diff;
            } else {
              const items = (activity.items ??= []);
              const index = items.findIndex(({ id }) => id === event.item.id);
              if (index === -1) items.push(event.item);
              else items[index] = event.item;
              if (items.length > 12) items.shift();
            }
          }),
        steering: (steer) => {
          active.steer = steer;
        },
        ask: (questions, expires) => {
          if (signal.aborted || expires.aborted || active.questions.size >= 8)
            return Promise.resolve(null);
          const id = randomUUID();
          const cancel = () => {
            const pending = active.questions.get(id);
            if (!pending) return;
            active.questions.delete(id);
            pending.resolve(null);
            this.notifyChanged(projectId);
          };
          return new Promise<Record<string, string> | null>((resolve) => {
            active.questions.set(id, {
              request: { id, jobId: job.id, chatId: chat.id, questions },
              resolve,
            });
            expires.addEventListener('abort', cancel, { once: true });
            this.notifyChanged(projectId);
          }).finally(() => expires.removeEventListener('abort', cancel));
        },
        identify: (threadId, turnId, effective, submittedText) =>
          update((entry) => {
            entry.threadId = threadId;
            entry.turnId = turnId;
            if (effective) entry.effectiveSettings = effective;
            if (submittedText) entry.submittedText = submittedText;
            if (job.input) entry.submittedAt = new Date().toISOString();
          }),
        approve: (detail, expires) => {
          if (signal.aborted || expires?.aborted || active.approvals.size >= 8)
            return Promise.resolve(false);
          const id = randomUUID();
          const cancel = () => {
            const pending = active.approvals.get(id);
            if (!pending) return;
            active.approvals.delete(id);
            pending.resolve(false);
            this.notifyChanged(projectId);
          };
          return new Promise<boolean>((resolve) => {
            active.approvals.set(id, {
              request: { ...detail, id, jobId: job.id, chatId: chat.id },
              resolve,
            });
            expires?.addEventListener('abort', cancel, { once: true });
            this.notifyChanged(projectId);
          }).finally(() => expires?.removeEventListener('abort', cancel));
        },
      })) {
        await update((entry) => {
          entry.answer += chunk;
        });
      }
      await active.steeringPending?.catch(() => {});
      await update((entry) => {
        entry.status = signal.aborted ? 'interrupted' : 'complete';
        entry.finishedAt = new Date().toISOString();
      });
    } catch (error) {
      await active.steeringPending?.catch(() => {});
      await update((entry) => {
        entry.finishedAt = new Date().toISOString();
        entry.status =
          signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
            ? 'interrupted'
            : 'failed';
        if (entry.status === 'failed')
          entry.error = redactActivity(
            error instanceof Error ? error.message : String(error),
            2_000,
          );
      });
    } finally {
      this.clearApprovals(active);
      this.notifyChanged(projectId);
    }
  }
}
