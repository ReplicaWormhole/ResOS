import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Project } from '../shared/desktop-api.js';
import type { ChatJob, Conversation } from '../shared/notebook-api.js';
import type { ChatService } from '../jobs/chat-service.js';

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const maxBodyBytes = 64 * 1024;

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
}

interface BridgeRun {
  id: string;
  requestId: string;
  status: ChatJob['status'];
  error?: string;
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

function snapshot(conversation: Conversation) {
  const messages: BridgeMessage[] = [];
  const runs: BridgeRun[] = [];
  for (const turn of conversation.turns) {
    const question = turn.revisions?.at(-1);
    messages.push({
      id: turn.id,
      revisionId: question?.id ?? turn.id,
      role: 'user',
      source: question?.text ?? turn.question,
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
      runs.push({
        id: job.id,
        requestId: job.requestId ?? job.id,
        status: job.status,
        ...(job.status === 'failed'
          ? { error: 'The run failed. See ResOS for details.' }
          : {}),
      });
    }
  }
  return { id: conversation.id, title: conversation.title, messages, runs };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > maxBodyBytes)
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

function pathSegments(pathname: string): string[] | undefined {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.some((part) => !identifier.test(part))) return undefined;
  return parts;
}

export class BridgeServer {
  private server?: Server;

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
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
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
          conversations.map(({ id, title }) => ({ id, title })),
        );
        return;
      }
      if (parts[3] !== 'conversations' || !parts[4]) {
        send(response, 404, { error: 'Resource not found.' });
        return;
      }
      const conversation = (await this.options.chats.list(project.id)).find(
        ({ id }) => id === parts[4],
      );
      if (!conversation) {
        send(response, 404, { error: 'Conversation not found.' });
        return;
      }
      if (request.method === 'GET' && parts.length === 5) {
        send(response, 200, snapshot(conversation));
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
        const body = await readJson(request);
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
          );
          const saved = (await this.options.chats.list(project.id)).find(
            ({ id }) => id === conversation.id,
          );
          const job = saved?.turns
            .flatMap((turn) => turn.jobs)
            .find((attempt) => attempt.requestId === body.requestId);
          if (!job) throw new Error('Could not read the accepted run.');
          const run: BridgeRun = {
            id: job.id,
            requestId: body.requestId,
            status: job.status,
            ...(job.status === 'failed'
              ? { error: 'The run failed. See ResOS for details.' }
              : {}),
          };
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
