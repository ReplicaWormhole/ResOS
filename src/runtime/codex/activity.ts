import type { ActivityItem } from '../../shared/notebook-api.js';
import type { RuntimeControls } from '../chat-runtime.js';
import { object } from './stdio-rpc.js';

const environmentSecrets = Object.entries(process.env)
  .filter(
    ([name, value]) =>
      /(?:secret|token|password|passwd|api[_-]?key|credentials)/i.test(name) &&
      typeof value === 'string' &&
      value.length >= 8,
  )
  .map(([, value]) => value!);

export function redactActivity(
  text: string,
  limit: number,
  secrets: Iterable<string> = [],
): string {
  for (const secret of [...environmentSecrets, ...secrets])
    if (secret) text = text.replaceAll(secret, '[redacted]');
  return (
    text
      // eslint-disable-next-line no-control-regex -- Command output can contain ANSI escapes.
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(
        /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g,
        '[redacted private key]',
      )
      .replace(
        /\b(?:Bearer\s+[^\s"',;]+|(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,})/gi,
        '[redacted]',
      )
      .replace(
        /(\b[\w-]*(?:secret|token|password|passwd|api[_-]?key|authorization|credentials)[\w-]*["']?\s*[:=]\s*)[^\r\n]*/gi,
        '$1[redacted]',
      )
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
      .slice(0, limit)
  );
}

export class CodexActivity {
  private readonly commands = new Map<
    string,
    { item: ActivityItem; raw: string; capped?: boolean }
  >();

  constructor(
    private readonly report: RuntimeControls['report'],
    private readonly redact: (text: string, limit: number) => string,
  ) {}

  async consume(method: string, params: Record<string, unknown>) {
    const report = this.report;
    if (!report) return;
    if (method === 'turn/plan/updated' && Array.isArray(params.plan))
      await report({
        plan: params.plan.slice(0, 30).map((raw) => {
          const { step, status } = object(raw);
          return {
            step: this.redact(String(step ?? ''), 512),
            status: this.redact(String(status ?? ''), 40),
          };
        }),
      });
    if (method === 'turn/diff/updated' && typeof params.diff === 'string')
      await report({ diff: this.redact(params.diff, 24_000) });
    if (
      method === 'item/commandExecution/outputDelta' &&
      typeof params.itemId === 'string' &&
      typeof params.delta === 'string'
    ) {
      const command = this.commands.get(params.itemId);
      if (!command || command.capped) return;
      const chunk = command.raw + params.delta;
      command.raw = chunk.slice(0, 12_000);
      command.capped = chunk.length > command.raw.length;
      const visible = this.redact(
        command.raw.slice(0, command.raw.lastIndexOf('\n') + 1),
        10_000,
      );
      if (visible !== command.item.output) {
        command.item = { ...command.item, output: visible };
        await report({ item: command.item });
      }
      return;
    }
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = object(params.item);
    if (typeof item.id !== 'string' || item.id.length > 200) return;
    const id = item.id;
    const status =
      typeof item.status === 'string'
        ? this.redact(item.status, 40)
        : method === 'item/started'
          ? 'inProgress'
          : 'finished';
    if (item.type === 'commandExecution') {
      const previous = this.commands.get(id);
      const completed = method === 'item/completed';
      const raw =
        completed && typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput
          : (previous?.raw ?? '');
      const title =
        typeof item.command === 'string'
          ? this.redact(item.command, 1024)
          : (previous?.item.title ?? 'Command');
      const record: ActivityItem = {
        id,
        kind: 'command',
        title,
        status,
        output: completed
          ? this.redact(raw.slice(0, 16_000), 10_000) +
            (raw.length > 12_000 || previous?.capped
              ? '\n[Output truncated]'
              : '')
          : '',
        ...(typeof item.exitCode === 'number' &&
        Number.isSafeInteger(item.exitCode)
          ? { exitCode: item.exitCode }
          : {}),
      };
      if (completed) this.commands.delete(id);
      else {
        this.commands.set(id, { item: record, raw: '' });
        if (this.commands.size > 16)
          this.commands.delete(this.commands.keys().next().value!);
      }
      await report({ item: record });
    }
    if (item.type === 'fileChange' && Array.isArray(item.changes))
      await report({
        item: {
          id,
          kind: 'files',
          title: 'File changes',
          status,
          output: item.changes
            .slice(0, 12)
            .map((raw) => {
              const { path, diff } = object(raw);
              return (
                this.redact(String(path ?? ''), 400) +
                '\n' +
                this.redact(
                  typeof diff === 'string' ? diff.slice(0, 1400) : '',
                  1200,
                )
              );
            })
            .join('\n\n')
            .slice(0, 12_000),
        },
      });
  }
}
