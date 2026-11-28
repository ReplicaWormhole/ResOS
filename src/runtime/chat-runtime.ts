import type {
  ApprovalRequest,
  ActivityItem,
  ProjectSkill,
  RunActivity,
  RunQuestion,
  ContextEntry,
  EffectiveRunSettings,
  HarnessModel,
  IntegrationInventory,
  RunSettings,
  RunUsage,
  FileExcerpt,
  FileSource,
  NotebookMatch,
  Passage,
} from '../shared/notebook-api.js';

export interface ChatRequest {
  readonly projectId: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly question: string;
  readonly context: readonly ContextEntry[];
  readonly excerpts?: readonly FileExcerpt[];
  readonly passages?: readonly Passage[];
  readonly fileSource?: FileSource;
  readonly skillIds?: readonly string[];
  readonly imagePath?: string;
}

export interface RuntimeControls {
  readonly signal: AbortSignal;
  readonly initialInput?: string;
  readonly settings?: RunSettings;
  report?(
    event:
      | { step: string }
      | { summaryDelta: string }
      | { summary: string }
      | { usage: RunUsage }
      | { item: ActivityItem }
      | { plan: NonNullable<RunActivity['plan']> }
      | { diff: string },
  ): Promise<void>;
  lookupNotebook?(query: string): Promise<NotebookMatch[]>;
  identify?(
    threadId: string,
    turnId: string,
    effective?: EffectiveRunSettings,
    submittedText?: string,
  ): Promise<void>;
  steering?(
    send: (
      turnId: string,
      id: string,
      text: string,
      skillIds: string[],
    ) => Promise<'accepted' | 'ended'>,
  ): void;
  ask?(
    questions: RunQuestion[],
    expires: AbortSignal,
  ): Promise<Record<string, string> | null>;
  approve(
    request: Omit<ApprovalRequest, 'id' | 'jobId' | 'chatId'>,
    expires?: AbortSignal,
  ): Promise<boolean>;
}

export interface ChatRuntime {
  readonly inputLimitBytes?: number;
  readonly supportsNotebookLookup?: boolean;
  integrationInventory?(cwd: string): Promise<IntegrationInventory>;
  listSkills?(cwd: string): Promise<ProjectSkill[]>;
  listModels?(cwd: string): Promise<HarnessModel[]>;
  stream(
    request: ChatRequest,
    controls: RuntimeControls,
  ): AsyncIterable<string>;
}
