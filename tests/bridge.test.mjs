/* global fetch */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { BridgeServer } from '../dist/bridge/bridge-server.js';
import { ChatService } from '../dist/jobs/chat-service.js';
import { NotebookStore } from '../dist/notebook/notebook-store.js';
import { demoRuntime } from '../dist/runtime/demo-runtime.js';

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await setTimeout(10);
  }
  assert.fail('Timed out waiting for the demo response.');
}

test('Bridge v1 serves four endpoints and deduplicates across restart with demo runtime', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notebookPath = join(root, 'notebook.json');
  const project = { id: 'project_1', root, name: 'Disposable project' };
  const token = 'a'.repeat(64);
  let service = new ChatService(
    new NotebookStore(notebookPath),
    demoRuntime,
    () => {},
    'demo',
  );
  let conversation = await service.create(project.id);

  async function startBridge() {
    const bridge = new BridgeServer({
      token: { value: token, projectIds: async () => new Set([project.id]) },
      projects: async () => [project],
      chats: service,
      runtime: 'demo',
    });
    const { port } = await bridge.listen(0);
    t.after(() => bridge.close());
    return {
      bridge,
      request: (path, init = {}) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, ...init.headers },
        }),
    };
  }
  let { request, bridge } = await startBridge();
  const projectsResponse = await request('/v1/projects');
  assert.equal(projectsResponse.status, 200);
  assert.deepEqual(await projectsResponse.json(), [
    { id: project.id, name: project.name },
  ]);

  const conversationsResponse = await request(
    `/v1/projects/${project.id}/conversations`,
  );
  assert.equal(conversationsResponse.status, 200);
  assert.deepEqual(await conversationsResponse.json(), [
    { id: conversation.id, title: conversation.title },
  ]);

  const snapshotPath = `/v1/projects/${project.id}/conversations/${conversation.id}`;
  const snapshotResponse = await request(snapshotPath);
  assert.equal(snapshotResponse.status, 200);
  assert.deepEqual(await snapshotResponse.json(), {
    id: conversation.id,
    title: conversation.title,
    messages: [],
    runs: [],
  });

  const source = 'Explain \u03bb and preserve **Markdown** exactly.';
  const body = JSON.stringify({ requestId: 'ios_request-1', source });
  const postPath = `${snapshotPath}/runs`;
  const accepted = await request(postPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(accepted.status, 202);
  const firstRun = await accepted.json();
  assert.equal(firstRun.requestId, 'ios_request-1');

  const replay = await request(postPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).id, firstRun.id);
  await waitFor(
    async () =>
      (await service.list(project.id))[0].turns[0].jobs[0].status ===
      'complete',
  );
  let saved = (await service.list(project.id))[0];
  assert.equal(saved.turns.length, 1);
  assert.equal(saved.turns[0].question, source);
  assert.equal(saved.turns[0].jobs.length, 1);
  assert.equal(saved.turns[0].jobs[0].status, 'complete');

  const conflict = await request(postPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'ios_request-1',
      source: 'different input',
    }),
  });
  assert.equal(conflict.status, 409);
  await bridge.close();
  service.close();

  service = new ChatService(
    new NotebookStore(notebookPath),
    demoRuntime,
    () => {},
    'demo',
  );
  ({ request } = await startBridge());
  const restartedReplay = await request(postPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(restartedReplay.status, 200);
  assert.equal((await restartedReplay.json()).id, firstRun.id);
  saved = (await service.list(project.id))[0];
  assert.equal(saved.turns.length, 1);
  assert.equal(saved.turns[0].jobs.length, 1);
  assert.equal(saved.turns[0].jobs[0].status, 'complete');
  const completedSnapshot = await (await request(snapshotPath)).json();
  assert.ok(
    completedSnapshot.messages.some((message) => message.role === 'assistant'),
  );
  assert.equal(completedSnapshot.runs.length, 1);
});

test('Bridge v1 rejects invalid credentials, inaccessible resources, and malformed input', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-errors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: 'p', root, name: 'P' };
  const service = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    demoRuntime,
    () => {},
    'demo',
  );
  t.after(() => service.close());
  const chat = await service.create('p');
  const bridge = new BridgeServer({
    token: { value: 'b'.repeat(64), projectIds: async () => new Set(['p']) },
    projects: async () => [project],
    chats: service,
    runtime: 'demo',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${url}/v1/projects`)).status, 401);
  const headers = {
    Authorization: `Bearer ${'b'.repeat(64)}`,
    'Content-Type': 'application/json',
  };
  assert.equal(
    (await fetch(`${url}/v1/projects/other/conversations`, { headers })).status,
    404,
  );
  assert.equal(
    (await fetch(`${url}/v1/projects/p/conversations/missing`, { headers }))
      .status,
    404,
  );
  const badInput = await fetch(
    `${url}/v1/projects/p/conversations/${chat.id}/runs`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'bad id', source: 'hi' }),
    },
  );
  assert.equal(badInput.status, 400);
});
