import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  validFileExcerpt,
  validFileExcerpts,
  MAX_CHAT_FILES,
  validChatFileReference,
  validFileSource,
} from '../shared/file-excerpt.js';
import type {
  ChatJob,
  ChatTurn,
  Conversation,
  FileNote,
} from '../shared/notebook-api.js';
import {
  validHarness,
  validRunSettings,
  validSettingId,
} from '../shared/run-settings.js';
import { readJson, replaceJson } from '../storage/local-json.js';
import {
  MAX_LOOKUP_QUERY,
  MAX_LOOKUP_RESULTS,
  MAX_NOTEBOOK_LOOKUPS,
} from './lookup.js';

interface NotebookData {
  version: 2;
  conversations: Conversation[];
  fileNotes: FileNote[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPassage(value: unknown): boolean {
  return (
    isRecord(value) &&
    ['conversationId', 'messageId', 'revisionId', 'quote'].every(
      (key) => typeof value[key] === 'string',
    ) &&
    typeof value.start === 'number' &&
    Number.isSafeInteger(value.start) &&
    value.start >= 0 &&
    typeof value.end === 'number' &&
    Number.isSafeInteger(value.end) &&
    value.end > value.start
  );
}

function arePassages(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 5 && value.every(isPassage);
}

function isFileNote(value: unknown): value is FileNote {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.text === 'string' &&
    validFileExcerpt(value.excerpt)
  );
}

function isAuthor(value: unknown): boolean {
  return value === 'user' || value === 'agent';
}

function isInput(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.initialText === 'string' &&
    typeof value.limitBytes === 'number' &&
    Number.isSafeInteger(value.limitBytes) &&
    typeof value.usedBytes === 'number' &&
    Number.isSafeInteger(value.usedBytes) &&
    value.usedBytes > 0 &&
    value.usedBytes <= value.limitBytes &&
    value.usedBytes === Buffer.byteLength(value.initialText) &&
    typeof value.lookupEnabled === 'boolean' &&
    Array.isArray(value.omitted) &&
    value.omitted.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.conversationId === 'string' &&
        typeof entry.turnId === 'string' &&
        typeof entry.questionRevisionId === 'string' &&
        (entry.answerRevisionId === undefined ||
          typeof entry.answerRevisionId === 'string') &&
        typeof entry.retainedQuote === 'boolean',
    )
  );
}

function isLookup(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.query === 'string' &&
    value.query.length <= MAX_LOOKUP_QUERY &&
    Array.isArray(value.matches) &&
    value.matches.length <= MAX_LOOKUP_RESULTS &&
    value.matches.every(
      (match) =>
        isRecord(match) &&
        ['conversationId', 'messageId', 'revisionId', 'title', 'excerpt'].every(
          (key) => typeof match[key] === 'string',
        ) &&
        isAuthor(match.author),
    )
  );
}

function areSkillIds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 5 &&
    value.every((id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
  );
}

function isContext(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.conversationId === 'string' &&
        typeof entry.turnId === 'string' &&
        typeof entry.question === 'string' &&
        (entry.steering === undefined ||
          (Array.isArray(entry.steering) &&
            entry.steering.every((message) => typeof message === 'string'))) &&
        ['answer', 'jobId', 'questionRevisionId', 'answerRevisionId'].every(
          (key) => entry[key] === undefined || typeof entry[key] === 'string',
        ) &&
        (entry.questionAuthor === undefined ||
          isAuthor(entry.questionAuthor)) &&
        (entry.answerAuthor === undefined || isAuthor(entry.answerAuthor)) &&
        (entry.passage === undefined || isPassage(entry.passage)) &&
        (entry.excerpts === undefined || validFileExcerpts(entry.excerpts)) &&
        (entry.passages === undefined || arePassages(entry.passages)),
    )
  );
}

function isHistory(value: Record<string, unknown>): boolean {
  return (
    (value.revisions === undefined ||
      (Array.isArray(value.revisions) &&
        value.revisions.length > 0 &&
        value.revisions.every(
          (item) =>
            isRecord(item) &&
            typeof item.id === 'string' &&
            typeof item.text === 'string' &&
            (item.author === 'agent' || item.author === 'user') &&
            (item.createdAt === undefined ||
              typeof item.createdAt === 'string'),
        ))) &&
    (value.notes === undefined ||
      (Array.isArray(value.notes) &&
        value.notes.every(
          (note) =>
            isRecord(note) &&
            typeof note.id === 'string' &&
            typeof note.revisionId === 'string' &&
            typeof note.text === 'string' &&
            (note.passage === undefined || isPassage(note.passage)),
        )))
  );
}

function validUsage(usage: Record<string, unknown>): boolean {
  return ['input', 'output', 'reasoning'].every((key) => {
    const count = usage[key];
    return (
      typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    );
  });
}

function isJob(value: unknown): value is ChatJob {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.cwd === 'string' &&
    typeof value.answer === 'string' &&
    (value.error === undefined || typeof value.error === 'string') &&
    (value.queueNext === undefined || value.queueNext === true) &&
    (value.skillIds === undefined || areSkillIds(value.skillIds)) &&
    (value.steering === undefined ||
      (Array.isArray(value.steering) &&
        value.steering.length <= 20 &&
        value.steering.every(
          (entry) =>
            isRecord(entry) &&
            typeof entry.id === 'string' &&
            typeof entry.text === 'string' &&
            areSkillIds(entry.skillIds),
        ))) &&
    (value.activity === undefined ||
      (isRecord(value.activity) &&
        (value.activity.diff === undefined ||
          typeof value.activity.diff === 'string') &&
        (value.activity.items === undefined ||
          (Array.isArray(value.activity.items) &&
            value.activity.items.length <= 12 &&
            value.activity.items.every(
              (item) =>
                isRecord(item) &&
                (item.kind === 'command' || item.kind === 'files') &&
                typeof item.id === 'string' &&
                typeof item.title === 'string' &&
                typeof item.status === 'string' &&
                (item.output === undefined ||
                  typeof item.output === 'string') &&
                (item.exitCode === undefined ||
                  Number.isSafeInteger(item.exitCode)),
            ))) &&
        (value.activity.plan === undefined ||
          (Array.isArray(value.activity.plan) &&
            value.activity.plan.length <= 30 &&
            value.activity.plan.every(
              (item) =>
                isRecord(item) &&
                typeof item.step === 'string' &&
                typeof item.status === 'string',
            ))) &&
        (value.activity.steps === undefined ||
          (Array.isArray(value.activity.steps) &&
            value.activity.steps.every((step) => typeof step === 'string'))) &&
        (value.activity.summary === undefined ||
          typeof value.activity.summary === 'string') &&
        (value.activity.usage === undefined ||
          (isRecord(value.activity.usage) &&
            validUsage(value.activity.usage))))) &&
    [
      'startedAt',
      'finishedAt',
      'threadId',
      'turnId',
      'submittedAt',
      'submittedText',
    ].every(
      (field) => value[field] === undefined || typeof value[field] === 'string',
    ) &&
    (value.runtime === undefined || validHarness(value.runtime)) &&
    (value.requestId === undefined || typeof value.requestId === 'string') &&
    (value.queueOrder === undefined ||
      (typeof value.queueOrder === 'number' &&
        Number.isSafeInteger(value.queueOrder))) &&
    (value.retryOf === undefined || typeof value.retryOf === 'string') &&
    (value.context === undefined || isContext(value.context)) &&
    (value.input === undefined || isInput(value.input)) &&
    (value.settings === undefined || validRunSettings(value.settings)) &&
    (value.effectiveSettings === undefined ||
      (isRecord(value.effectiveSettings) &&
        (value.effectiveSettings.model === undefined ||
          validSettingId(value.effectiveSettings.model)) &&
        (value.effectiveSettings.effort === undefined ||
          validSettingId(value.effectiveSettings.effort)))) &&
    (value.lookups === undefined ||
      (Array.isArray(value.lookups) &&
        value.lookups.length <= MAX_NOTEBOOK_LOOKUPS &&
        value.lookups.every(isLookup))) &&
    isHistory(value) &&
    (value.status === 'queued' ||
      value.status === 'running' ||
      value.status === 'complete' ||
      value.status === 'interrupted' ||
      value.status === 'failed')
  );
}

export function validInkRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function validInkPage(
  value: unknown,
): value is { revision: string; page: number } {
  return (
    isRecord(value) &&
    validInkRevision(value.revision) &&
    typeof value.page === 'number' &&
    Number.isSafeInteger(value.page) &&
    value.page >= 1
  );
}

function isTurn(value: unknown): value is ChatTurn {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.question === 'string' &&
    (value.imageId === undefined ||
      (typeof value.imageId === 'string' &&
        /^[0-9a-f]{64}$/.test(value.imageId))) &&
    (value.inkPage === undefined ||
      (value.imageId !== undefined && validInkPage(value.inkPage))) &&
    (value.excerpts === undefined || validFileExcerpts(value.excerpts)) &&
    (value.passages === undefined || arePassages(value.passages)) &&
    isHistory(value) &&
    Array.isArray(value.jobs) &&
    value.jobs.length > 0 &&
    value.jobs.every(isJob)
  );
}

function isConversation(value: unknown): value is Conversation {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.title === 'string' &&
    (value.customTitle === undefined || value.customTitle === true) &&
    (value.source === undefined ||
      (isRecord(value.source) &&
        isPassage(value.source) &&
        isContext(value.source.context))) &&
    (value.fileSource === undefined ||
      (validFileSource(value.fileSource) &&
        (!value.fileSource.excerpt ||
          value.fileSource.excerpt.projectId === value.projectId))) &&
    (value.files === undefined ||
      (Array.isArray(value.files) &&
        value.files.length <= MAX_CHAT_FILES &&
        value.files.every(validChatFileReference))) &&
    (value.inkPDFRevision === undefined ||
      validInkRevision(value.inkPDFRevision)) &&
    Array.isArray(value.turns) &&
    value.turns.every(isTurn)
  );
}

export class NotebookStore {
  private pendingWrite: Promise<unknown> = Promise.resolve();
  private data?: NotebookData;

  constructor(private readonly filePath: string) {}

  imagePath(id: string): string {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid image ID.');
    return join(dirname(this.filePath), 'chat-images', id + '.jpg');
  }

  async readImage(id: string): Promise<Buffer | undefined> {
    try {
      return await readFile(this.imagePath(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async saveImage(id: string, bytes: Buffer): Promise<void> {
    const destination = this.imagePath(id);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = destination + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private inkFolder(projectId: string, chatId: string): string {
    const key = createHash('sha256')
      .update(JSON.stringify([projectId, chatId]))
      .digest('hex');
    return join(dirname(this.filePath), 'chat-ink', key);
  }

  private inkPath(projectId: string, chatId: string, revision: string): string {
    if (!validInkRevision(revision))
      throw new Error('Invalid ink PDF revision.');
    return join(this.inkFolder(projectId, chatId), revision + '.pdf');
  }

  async hasInkPDF(
    projectId: string,
    chatId: string,
    revision: string,
  ): Promise<boolean> {
    try {
      await access(this.inkPath(projectId, chatId, revision));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return false;
    }
  }

  readInkPDF(
    projectId: string,
    chatId: string,
    revision: string,
  ): Promise<Buffer> {
    return readFile(this.inkPath(projectId, chatId, revision));
  }

  async saveInkPDF(
    projectId: string,
    chatId: string,
    revision: string,
    bytes: Buffer,
  ): Promise<void> {
    if (await this.hasInkPDF(projectId, chatId, revision)) return;
    const destination = this.inkPath(projectId, chatId, revision);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = destination + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  pruneImages(ids: string[]): Promise<void> {
    const prune = this.pendingWrite.then(async () => {
      const { conversations } = await this.load();
      const retained = new Set(
        conversations.flatMap(({ turns }) =>
          turns.map(({ imageId }) => imageId),
        ),
      );
      for (const id of new Set(ids)) {
        if (!retained.has(id)) await rm(this.imagePath(id), { force: true });
      }
    });
    this.pendingWrite = prune.catch(() => {});
    return prune;
  }

  private async load(): Promise<NotebookData> {
    if (this.data) return this.data;
    const data = await readJson(this.filePath);
    if (data === undefined)
      return { version: 2, conversations: [], fileNotes: [] };
    if (
      !isRecord(data) ||
      (data.version !== 1 && data.version !== 2) ||
      (data.version === 2 &&
        (!Array.isArray(data.fileNotes) ||
          !data.fileNotes.every(isFileNote))) ||
      !Array.isArray(data.conversations) ||
      !data.conversations.every(isConversation)
    ) {
      throw new Error('The saved notebook has an unsupported format.');
    }
    return {
      version: 2,
      conversations: data.conversations,
      fileNotes: data.version === 2 ? (data.fileNotes as FileNote[]) : [],
    };
  }

  async list(projectId: string): Promise<Conversation[]> {
    await this.pendingWrite;
    return structuredClone(
      (await this.load()).conversations.filter(
        (chat) => chat.projectId === projectId,
      ),
    );
  }

  async listFileNotes(projectId: string): Promise<FileNote[]> {
    await this.pendingWrite;
    return structuredClone(
      (await this.load()).fileNotes.filter(
        (note) => note.excerpt.projectId === projectId,
      ),
    );
  }

  change<T>(
    update: (
      conversations: Conversation[],
      fileNotes: FileNote[],
    ) => T | Promise<T>,
  ): Promise<T> {
    const write = this.pendingWrite.then(async () => {
      const next = structuredClone(await this.load());
      const result = await update(next.conversations, next.fileNotes);
      await replaceJson(this.filePath, next);
      this.data = next;
      return structuredClone(result);
    });
    this.pendingWrite = write.catch(() => {});
    return write;
  }

  async recover(): Promise<void> {
    const { conversations } = await this.load();
    if (
      !conversations.some((chat) =>
        chat.turns.some((turn) =>
          turn.jobs.some(
            (job) => job.status === 'running' || job.status === 'queued',
          ),
        ),
      )
    )
      return;
    await this.change((chats) => {
      for (const chat of chats) {
        for (const turn of chat.turns) {
          for (const job of turn.jobs) {
            if (job.status === 'running' || job.status === 'queued')
              job.status = 'interrupted';
          }
        }
      }
    });
  }
}
