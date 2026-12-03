import { EventEmitter, on } from 'node:events';
import type {
  ChatRequest,
  ChatRuntime,
  RuntimeControls,
} from '../chat-runtime.js';
import { formatInitialInput } from '../../notebook/prepare-context.js';
import type { HarnessModel, RunQuestion } from '../../shared/notebook-api.js';
import {
  validSettingId,
  validateModelSelection,
} from '../../shared/run-settings.js';
import { readIntegrations } from './integrations.js';
import { CodexActivity, redactActivity } from './activity.js';
import { skillCatalog, skillInputs } from './skill-catalog.js';
import { codexModels } from './model-catalog.js';
import { object, StdioRpc } from './stdio-rpc.js';

const approvalMethods = new Map([
  ['item/commandExecution/requestApproval', 'Command execution'],
  ['item/fileChange/requestApproval', 'File changes'],
  ['item/permissions/requestApproval', 'Additional permissions'],
]);

const notebookTool = {
  type: 'function',
  name: 'resos_search_notebook',
  description:
    'Search recent saved message revisions in the current ResOS project. Returns short excerpts and their source IDs. Does not read files or notes.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Literal phrase to search for' },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

const disabledFeatures = [
  'apps',
  'hooks',
  'plugins',
  'remote_plugin',
  'skill_mcp_dependency_install',
  'multi_agent',
  'in_app_browser',
  'in_app_local_automation',
];

const scopedOverrides = disabledFeatures.map(
  (feature) => 'features.' + feature + '=false',
);

export class CodexRuntime implements ChatRuntime {
  readonly supportsNotebookLookup = true;
  private readonly clients = new Set<StdioRpc>();
  private readonly protectedValues = new Set<string>();

  protectActivityValue(value: string): void {
    if (value) this.protectedValues.add(value);
  }

  constructor(
    private readonly executable: string,
    private readonly clientVersion = 'dev',
  ) {}

  close(): void {
    for (const client of this.clients) client.close();
  }

  private async connect(
    cwd: string,
    overrides: readonly string[],
    experimental: boolean,
    signal?: AbortSignal,
  ): Promise<StdioRpc> {
    signal?.throwIfAborted();
    const client = new StdioRpc(this.executable, cwd, overrides);
    this.clients.add(client);
    const cancel = () => client.close();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await client.call('initialize', {
        ...(experimental ? { capabilities: { experimentalApi: true } } : {}),
        clientInfo: {
          name: 'resos',
          title: 'ResOS',
          version: this.clientVersion,
        },
      });
      client.notify('initialized');
      return client;
    } catch (error) {
      this.disconnect(client);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  private disconnect(client: StdioRpc): void {
    this.clients.delete(client);
    client.close();
  }

  async listModels(cwd: string): Promise<HarnessModel[]> {
    const client = await this.connect(
      cwd,
      [...scopedOverrides, 'web_search="disabled"'],
      false,
    );
    try {
      return await codexModels(client);
    } finally {
      this.disconnect(client);
    }
  }

  async listSkills(cwd: string) {
    const client = await this.scopedClient(cwd, {
      settings: { harness: 'codex', mode: 'agent', projectWriteOnly: true },
      signal: new AbortController().signal,
      approve: async () => false,
    });
    try {
      return Array.from(
        (await skillCatalog(client, cwd)).values(),
        ({ id, name, description, enabled }) => ({
          id,
          name,
          description,
          enabled,
        }),
      );
    } finally {
      this.disconnect(client);
    }
  }

  async integrationInventory(cwd: string) {
    let initialConfig: Record<string, unknown> = {};
    const client = await this.scopedClient(
      cwd,
      {
        settings: { harness: 'codex', mode: 'agent', projectWriteOnly: true },
        signal: new AbortController().signal,
        approve: async () => false,
      },
      (config) => {
        initialConfig = config;
      },
    );
    try {
      return await readIntegrations(client, cwd, initialConfig);
    } finally {
      this.disconnect(client);
    }
  }

  private async scopedClient(
    cwd: string,
    controls: RuntimeControls,
    observeConfig?: (config: Record<string, unknown>) => void,
  ): Promise<StdioRpc> {
    const experimental = !!(controls.lookupNotebook || controls.ask);
    const open = (overrides: readonly string[]) =>
      this.connect(cwd, overrides, experimental, controls.signal);
    if (!controls.settings) return open([]);
    const webSearch =
      controls.settings.mode === 'ask' || controls.settings.projectWriteOnly
        ? 'live'
        : 'disabled';
    const overrides = [
      ...scopedOverrides,
      'web_search=' + JSON.stringify(webSearch),
    ];
    let client = await open(overrides);
    const cancel = () => client.close();
    controls.signal.addEventListener('abort', cancel, { once: true });
    try {
      const read = async () =>
        object((await client.call('config/read', { cwd })).config);
      const enabledMcp = (config: Record<string, unknown>) =>
        Object.entries(object(config.mcp_servers))
          .filter(([, value]) => object(value).enabled !== false)
          .map(([name]) => name);
      let config = await read();
      observeConfig?.(config);
      const servers = enabledMcp(config);
      if (servers.length) {
        if (servers.some((name) => !/^[A-Za-z0-9_-]+$/.test(name)))
          throw new Error(
            'Codex has an MCP server name that cannot be disabled safely.',
          );
        this.disconnect(client);
        client = await open([
          ...overrides,
          ...servers.map((name) => 'mcp_servers.' + name + '.enabled=false'),
        ]);
        config = await read();
      }
      const features = object(config.features);
      if (
        disabledFeatures.some((feature) => features[feature] !== false) ||
        enabledMcp(config).length
      ) {
        throw new Error(
          'Codex could not verify that external tools are disabled for this scoped run.',
        );
      }
      if (config.web_search !== webSearch)
        throw new Error(
          'Codex could not verify the requested web search mode.',
        );
      return client;
    } catch (error) {
      this.disconnect(client);
      throw error;
    } finally {
      controls.signal.removeEventListener('abort', cancel);
    }
  }

  async *stream(
    request: ChatRequest,
    controls: RuntimeControls,
  ): AsyncGenerator<string> {
    controls.signal.throwIfAborted();
    const client = await this.scopedClient(request.cwd, controls);
    const ask = controls.settings?.mode === 'ask';
    const approvalPolicy =
      ask || controls.settings?.projectWriteOnly ? 'never' : 'on-request';
    const events = new EventEmitter();
    const notifications = on(events, 'message');
    let threadId: string | undefined;
    let turnId: string | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let completedTurn: string | undefined;
    let steering: Promise<unknown> | undefined;
    const secrets = new Set(this.protectedValues);
    const redact = (text: string, limit: number) =>
      redactActivity(text, limit, secrets);
    const activity = new CodexActivity(controls.report, redact);
    let summary = '';
    const output = new Map<string, string>();
    const fileChanges = new Map<string, string>();
    const requests = new Map<string | number, AbortController>();

    function stop(): void {
      if (!threadId || !turnId) {
        client.close();
        return;
      }
      void client
        .call('turn/interrupt', { threadId, turnId })
        .catch(() => client.close());
      stopTimer = setTimeout(() => client.close(), 3000);
    }
    controls.signal.addEventListener('abort', stop, { once: true });
    client.on('closed', (error: Error) =>
      events.emit('message', 'closed', { error }),
    );
    client.on(
      'notification',
      (method: string, params: Record<string, unknown>) => {
        if (!threadId || params.threadId !== threadId) return;
        if (
          method === 'turn/completed' &&
          object(params.turn).id === turnId &&
          turnId
        ) {
          completedTurn = turnId;
          for (const pending of requests.values()) pending.abort();
        }
        if (method === 'item/started' && turnId && params.turnId === turnId) {
          const item = object(params.item);
          if (
            item.type === 'fileChange' &&
            typeof item.id === 'string' &&
            Array.isArray(item.changes)
          ) {
            fileChanges.set(
              item.id,
              redact(
                JSON.stringify(item.changes.slice(0, 16), null, 2),
                12_000,
              ),
            );
            if (fileChanges.size > 24)
              fileChanges.delete(fileChanges.keys().next().value!);
          }
        }
        if (
          method === 'serverRequest/resolved' &&
          (typeof params.requestId === 'number' ||
            typeof params.requestId === 'string')
        ) {
          requests.get(params.requestId)?.abort();
        }
        if (method === 'turn/started') {
          const id = object(params.turn).id;
          if (typeof id === 'string') turnId ??= id;
        }
        events.emit('message', method, params);
      },
    );
    client.on(
      'request',
      (
        id: string | number,
        method: string,
        params: Record<string, unknown>,
      ) => {
        if (method === 'item/tool/requestUserInput') {
          if (requests.has(id)) return;
          const questions = readQuestions(params.questions, redact);
          const askUser = controls.ask;
          if (
            !askUser ||
            !questions ||
            params.threadId !== threadId ||
            !threadId ||
            params.turnId !== turnId ||
            !turnId ||
            completedTurn === turnId ||
            controls.signal.aborted
          ) {
            client.respond(id, { answers: {} });
            return;
          }
          const expires = new AbortController();
          requests.set(id, expires);
          const timeout = params.autoResolutionMs;
          const timer =
            typeof timeout === 'number' &&
            Number.isSafeInteger(timeout) &&
            timeout > 0
              ? setTimeout(
                  () => {
                    if (closed || expires.signal.aborted || !requests.has(id))
                      return;
                    client.respond(id, { answers: {} });
                    expires.abort();
                  },
                  Math.min(timeout, 2_147_483_647),
                )
              : undefined;
          void askUser(questions, expires.signal)
            .catch(() => null)
            .then((answers) => {
              requests.delete(id);
              clearTimeout(timer);
              if (closed || expires.signal.aborted) return;
              for (const question of questions) {
                const answer = answers?.[question.id];
                if (question.secret && answer) secrets.add(answer);
              }
              client.respond(id, {
                answers: Object.fromEntries(
                  Object.entries(answers ?? {}).map(([key, answer]) => [
                    key,
                    { answers: [answer] },
                  ]),
                ),
              });
            });
          return;
        }
        if (method === 'item/tool/call') {
          const lookup = controls.lookupNotebook;
          const { query } = object(params.arguments);
          const respond = (success: boolean, text: string) => {
            if (!closed && !controls.signal.aborted)
              client.respond(id, {
                success,
                contentItems: [{ type: 'inputText', text }],
              });
          };
          if (
            !lookup ||
            !threadId ||
            !turnId ||
            params.threadId !== threadId ||
            params.turnId !== turnId ||
            params.tool !== notebookTool.name ||
            params.namespace != null ||
            typeof query !== 'string'
          ) {
            respond(false, 'Notebook lookup is unavailable for this request.');
            return;
          }
          void lookup(query).then(
            (matches) => respond(true, JSON.stringify(matches)),
            () =>
              respond(
                false,
                'Notebook lookup could not complete. Check the query and the per-run limit.',
              ),
          );
          return;
        }
        const kind = approvalMethods.get(method);
        if (!kind) {
          client.unsupported(id);
          return;
        }
        const scope =
          params.threadId === threadId &&
          !!threadId &&
          typeof params.turnId === 'string' &&
          !!turnId &&
          params.turnId === turnId &&
          completedTurn !== turnId;
        const permissions = Object.fromEntries(
          Object.entries(object(params.permissions)).filter(
            ([, value]) => value != null,
          ),
        );
        const changes =
          typeof params.itemId === 'string'
            ? fileChanges.get(params.itemId)
            : undefined;
        const detail = [
          typeof params.reason === 'string' ? params.reason : '',
          typeof params.command === 'string' ? params.command : '',
          typeof params.cwd === 'string'
            ? 'Working directory: ' + params.cwd
            : '',
          typeof params.grantRoot === 'string'
            ? 'Requested root: ' + params.grantRoot
            : '',
          params.networkApprovalContext
            ? JSON.stringify(params.networkApprovalContext)
            : '',
          params.permissions ? JSON.stringify(permissions) : '',
          changes ?? '',
        ]
          .filter(Boolean)
          .join('\n');
        // Only expose approval when a concrete action or scope is available for review.
        const reviewable =
          (typeof params.command === 'string' && !!params.command.trim()) ||
          (method === 'item/commandExecution/requestApproval' &&
            typeof object(params.networkApprovalContext).host === 'string') ||
          (method === 'item/permissions/requestApproval' &&
            Object.keys(permissions).length > 0) ||
          (method === 'item/fileChange/requestApproval' &&
            ((typeof params.grantRoot === 'string' && !!params.grantRoot) ||
              !!changes));
        if (requests.has(id)) return;
        const expires = new AbortController();
        requests.set(id, expires);
        const decide =
          approvalPolicy === 'on-request' &&
          scope &&
          reviewable &&
          !controls.signal.aborted
            ? controls.approve(
                { kind, detail: redact(detail, 12_000) },
                expires.signal,
              )
            : Promise.resolve(false);
        void decide
          .catch(() => false)
          .then((accept) => {
            requests.delete(id);
            if (closed || expires.signal.aborted) return;
            accept &&= !controls.signal.aborted;
            if (method === 'item/permissions/requestApproval') {
              client.respond(id, {
                permissions: accept ? permissions : {},
                scope: 'turn',
              });
            } else {
              client.respond(id, { decision: accept ? 'accept' : 'decline' });
            }
          });
      },
    );

    try {
      controls.signal.throwIfAborted();
      const settings = controls.settings;
      if (settings?.model)
        validateModelSelection(await codexModels(client), settings);
      const started = await client.call('thread/start', {
        cwd: request.cwd,
        sandbox: ask ? 'read-only' : 'workspace-write',
        approvalPolicy,
        ...(settings?.model ? { model: settings.model } : {}),
        ...(settings?.effort
          ? { config: { model_reasoning_effort: settings.effort } }
          : {}),
        approvalsReviewer: 'user',
        ephemeral: true,
        ...(controls.lookupNotebook ? { dynamicTools: [notebookTool] } : {}),
      });
      const id = object(started.thread).id;
      if (typeof id !== 'string')
        throw new Error('Codex did not return a thread ID.');
      threadId = id;
      const effective = {
        ...(validSettingId(started.model) ? { model: started.model } : {}),
        ...(validSettingId(started.reasoningEffort)
          ? { effort: started.reasoningEffort }
          : {}),
      };
      if (
        settings &&
        (started.approvalPolicy !== approvalPolicy ||
          started.cwd !== request.cwd ||
          object(started.sandbox).type !==
            (ask ? 'readOnly' : 'workspaceWrite'))
      )
        throw new Error(
          'Codex did not confirm the requested workspace and permissions.',
        );
      if (
        (settings?.model && effective.model !== settings.model) ||
        (settings?.effort && effective.effort !== settings.effort)
      )
        throw new Error(
          'Codex did not confirm the requested model or reasoning effort. Refresh the catalog and start a new run.',
        );
      const skills = request.skillIds?.length
        ? skillInputs(await skillCatalog(client, request.cwd), request.skillIds)
        : [];
      const submittedText = skillText(
        controls.initialInput ??
          formatInitialInput(request, !!controls.lookupNotebook),
        skills,
      );
      const turn = await client.call('turn/start', {
        threadId,
        cwd: request.cwd,
        approvalPolicy,
        approvalsReviewer: 'user',
        ...(settings?.model ? { model: settings.model } : {}),
        ...(settings?.effort ? { effort: settings.effort } : {}),
        sandboxPolicy: ask
          ? { type: 'readOnly', networkAccess: false }
          : {
              type: 'workspaceWrite',
              writableRoots: [request.cwd],
              networkAccess: settings?.projectWriteOnly === true,
              excludeTmpdirEnvVar: true,
              excludeSlashTmp: true,
            },
        input: [
          {
            type: 'text',
            text: submittedText,
            text_elements: [],
          },
          ...skills,
          ...(request.imagePath
            ? [{ type: 'localImage', path: request.imagePath }]
            : []),
        ],
      });
      const startedTurnId = object(turn.turn).id;
      if (typeof startedTurnId !== 'string')
        throw new Error('Codex did not return a turn ID.');
      turnId = startedTurnId;
      controls.steering?.(async (expectedTurnId, id, text, ids) => {
        if (
          closed ||
          completedTurn === startedTurnId ||
          controls.signal.aborted ||
          expectedTurnId !== startedTurnId
        )
          return 'ended';
        if (steering)
          throw new Error('A steering message is awaiting acknowledgment.');
        const send = async () => {
          const selected = ids.length
            ? skillInputs(await skillCatalog(client, request.cwd), ids)
            : [];
          if (
            closed ||
            completedTurn === startedTurnId ||
            controls.signal.aborted
          )
            return 'ended' as const;
          try {
            const result = await client.call('turn/steer', {
              threadId,
              expectedTurnId,
              clientUserMessageId: id,
              input: [
                {
                  type: 'text',
                  text: skillText(text, selected),
                  text_elements: [],
                },
                ...selected,
              ],
            });
            if (result.turnId !== startedTurnId)
              throw new Error('Codex did not confirm steering for this turn.');
            return 'accepted' as const;
          } catch (error) {
            if (
              completedTurn === startedTurnId ||
              (error instanceof Error &&
                /no active turn|turn id mismatch|turn id.*does not match|no turn.*in progress/i.test(
                  error.message,
                ))
            )
              return 'ended' as const;
            throw new Error(
              'Codex did not acknowledge steering. Your draft was kept.',
              { cause: error },
            );
          }
        };
        const pending = send();
        steering = pending;
        try {
          return await pending;
        } finally {
          if (steering === pending) steering = undefined;
        }
      });
      await controls.identify?.(
        threadId,
        turnId,
        effective.model || effective.effort ? effective : undefined,
        skills.length ? submittedText : undefined,
      );
      for await (const [method, raw] of notifications) {
        const params = object(raw);
        if (method === 'closed') throw params.error;
        if (method === 'turn/completed') {
          const completed = object(params.turn);
          if (completed.id !== turnId) continue;
          if (summary)
            await controls.report?.({ summary: redact(summary, 8_000) });
          if (completed.status === 'completed') return;
          if (completed.status === 'interrupted')
            throw new DOMException('Response interrupted.', 'AbortError');
          throw new Error(
            redact(
              String(
                object(completed.error).message ?? 'The Codex turn failed.',
              ),
              2_000,
            ),
          );
        }
        if (params.turnId !== turnId) continue;
        await activity.consume(method, params);
        const item = object(params.item);
        if (method === 'thread/tokenUsage/updated') {
          const usage = object(object(params.tokenUsage).total);
          const { inputTokens, outputTokens, reasoningOutputTokens } = usage;
          if (
            safeCount(inputTokens) &&
            safeCount(outputTokens) &&
            safeCount(reasoningOutputTokens)
          ) {
            await controls.report?.({
              usage: {
                input: inputTokens,
                output: outputTokens,
                reasoning: reasoningOutputTokens,
              },
            });
          }
        }
        if (
          method === 'item/reasoning/summaryTextDelta' &&
          typeof params.delta === 'string'
        ) {
          summary = (summary + params.delta).slice(0, 9_000);
          const complete = summary.slice(0, summary.lastIndexOf('\n') + 1);
          if (complete)
            await controls.report?.({ summary: redact(complete, 8_000) });
        }
        if (
          method === 'item/reasoning/summaryPartAdded' &&
          typeof params.summaryIndex === 'number' &&
          params.summaryIndex > 0
        ) {
          summary = (summary + '\n\n').slice(0, 9_000);
          await controls.report?.({ summary: redact(summary, 8_000) });
        }
        if (method === 'item/completed' && item.type === 'reasoning' && summary)
          await controls.report?.({ summary: redact(summary, 8_000) });
        if (method === 'item/started' || method === 'item/completed') {
          const label = activityLabel(item.type);
          if (label) {
            await controls.report?.({
              step:
                method === 'item/started'
                  ? label + ' started'
                  : label + ' finished',
            });
          }
        }
        const delta =
          method === 'item/agentMessage/delta' &&
          typeof params.delta === 'string'
            ? { id: params.itemId, text: params.delta }
            : method === 'item/completed' &&
                item.type === 'agentMessage' &&
                typeof item.text === 'string' &&
                !output.has(String(item.id))
              ? { id: item.id, text: item.text }
              : undefined;
        if (delta?.text && typeof delta.id === 'string') {
          const previous = output.get(delta.id);
          const separator = previous === undefined && output.size ? '\n\n' : '';
          output.set(delta.id, (previous ?? '') + delta.text);
          yield separator + delta.text;
        }
      }
    } finally {
      closed = true;
      if (steering && completedTurn === turnId) await steering.catch(() => {});
      for (const pending of requests.values()) pending.abort();
      clearTimeout(stopTimer);
      controls.signal.removeEventListener('abort', stop);
      await notifications.return?.();
      this.disconnect(client);
    }
  }
}

function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function activityLabel(type: unknown): string | undefined {
  switch (type) {
    case 'commandExecution':
      return 'Command';
    case 'fileChange':
      return 'File change';
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return 'Tool';
    case 'webSearch':
      return 'Web search';
    case 'plan':
      return 'Plan';
    case 'contextCompaction':
      return 'Context compaction';
    default:
      return undefined;
  }
}

function skillText(text: string, skills: readonly { name: string }[]): string {
  return skills.length
    ? skills.map(({ name }) => '$' + name).join(' ') + '\n\n' + text
    : text;
}

function readQuestions(
  raw: unknown,
  redact: (text: string, limit: number) => string,
): RunQuestion[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return;
  const questions: RunQuestion[] = [];
  const ids = new Set<string>();
  for (const entry of raw) {
    const { id, header, question, isSecret, isOther, options } = object(entry);
    if (
      typeof id !== 'string' ||
      !/^[\w.-]{1,128}$/.test(id) ||
      ids.has(id) ||
      typeof header !== 'string' ||
      typeof question !== 'string' ||
      (options != null && (!Array.isArray(options) || options.length > 20))
    )
      return;
    ids.add(id);
    const choices: RunQuestion['options'] = [];
    for (const rawOption of (options as unknown[]) ?? []) {
      const { label, description } = object(rawOption);
      if (
        typeof label !== 'string' ||
        !label ||
        label.length > 240 ||
        typeof description !== 'string'
      )
        return;
      if (redact(label, 240) !== label) return;
      choices.push({ label, description: redact(description, 500) });
    }
    questions.push({
      id,
      header: redact(header, 240),
      question: redact(question, 2_000),
      secret: isSecret === true,
      allowOther: isOther === true || choices.length === 0,
      options: choices,
    });
  }
  return questions;
}
