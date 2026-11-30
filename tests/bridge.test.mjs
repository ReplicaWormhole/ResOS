/* global AbortSignal, Buffer, fetch */

import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { TextDecoder } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { BridgeServer } from '../dist/bridge/bridge-server.js';
import { ChatService } from '../dist/jobs/chat-service.js';
import { NotebookStore } from '../dist/notebook/notebook-store.js';
import { ProjectRegistry } from '../dist/projects/project-registry.js';
import { demoRuntime } from '../dist/runtime/demo-runtime.js';
import { CodexRuntime } from '../dist/runtime/codex/codex-runtime.js';

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await setTimeout(10);
  }
  assert.fail('Timed out waiting for the demo response.');
}

test('Recent answers are bounded, ordered across projects, and restricted to the token scope', async (t) => {
  const projects = ['alpha', 'beta', 'private'].map((id) => ({ id, name: id }));
  const deniedReads = [];
  const job = (id, time, status = 'complete') => ({
    id,
    status,
    answer: id + '\n' + 'a'.repeat(300),
    finishedAt: new Date(time * 1000).toISOString(),
  });
  const bridge = new BridgeServer({
    token: {
      value: 'fixture',
      projectIds: async () => new Set(['alpha', 'beta']),
    },
    projects: async () => projects,
    chats: {
      async list(id) {
        if (id === 'private') deniedReads.push(id);
        const jobs =
          id === 'alpha'
            ? Array.from({ length: 55 }, (_, i) => job('alpha-' + i, i))
            : [
                job('beta-new', 100),
                job('beta-failed', 120, 'failed'),
                { ...job('undated', 200), finishedAt: undefined },
              ];
        return [{ id: 'chat-' + id, title: 'Discussion', turns: [{ jobs }] }];
      },
    },
    runtime: 'demo',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const url = `http://127.0.0.1:${port}/v1/recent-answers`;
  const headers = { authorization: 'Bearer fixture' };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url + '/invalid', { headers })).status, 404);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const answers = await response.json();
  assert.equal(answers.length, 50);
  assert.deepEqual(
    answers.slice(0, 2).map(({ messageId }) => messageId),
    ['beta-new', 'alpha-54'],
  );
  assert.equal(answers[0].finishedAt, 100);
  assert.equal(answers[0].preview.length, 240);
  assert.ok(answers[0].preview.startsWith('beta-new '));
  assert.deepEqual(deniedReads, []);
});

test('Bridge stores a screenshot, scopes reads, and gives the runtime the saved bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'notebook.json');
  const project = { id: 'project', root, name: 'Disposable project' };
  const jpeg = Buffer.from('ffd8ffe000ffd9', 'hex');
  let seen;
  const service = new ChatService(
    new NotebookStore(file),
    {
      async *stream(request) {
        seen = await readFile(request.imagePath);
        yield 'Image seen.';
      },
    },
    () => {},
    'demo',
  );
  const parent = await service.create(project.id);
  const other = await service.create(project.id);
  const bridge = new BridgeServer({
    token: { value: 'fixture', projectIds: async () => new Set([project.id]) },
    projects: async () => [project],
    chats: service,
    runtime: 'demo',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const base = '/v1/projects/project/conversations/';
  const path = base + parent.id;
  const request = (address, body) =>
    fetch('http://127.0.0.1:' + port + address, {
      headers: {
        authorization: 'Bearer fixture',
        'content-type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  const input = {
    requestId: 'image-test',
    source: 'What is shown?',
    imageJPEG: jpeg.toString('base64'),
  };
  assert.equal(
    (await request(path + '/runs', { ...input, imageJPEG: 'not-an-image' }))
      .status,
    400,
  );

  const upload = (content) =>
    fetch('http://127.0.0.1:' + port + path + '/ink-pdf', {
      method: 'POST',
      headers: {
        authorization: 'Bearer fixture',
        'content-type': 'application/pdf',
      },
      body: content,
    });
  assert.equal((await upload('%PDF- incomplete')).status, 400);
  const original = '%PDF-1.4\nfirst revision\n%%EOF';
  const uploaded = await upload(original);
  assert.equal(uploaded.status, 200);
  const { revision } = await uploaded.json();
  const inkPage = { revision, page: 1 };
  assert.equal(
    (await request(base + other.id + '/runs', { ...input, inkPage })).status,
    404,
  );
  assert.equal(
    (
      await request(path + '/runs', {
        ...input,
        inkPage: { ...inkPage, page: 0 },
      })
    ).status,
    400,
  );
  input.inkPage = inkPage;
  assert.equal((await request(path + '/runs', input)).status, 202);
  assert.equal((await request(path + '/runs', input)).status, 200);
  assert.equal(
    (
      await request(path + '/runs', {
        ...input,
        imageJPEG: undefined,
        inkPage: undefined,
      })
    ).status,
    409,
  );
  const completed = await waitFor(async () => {
    const saved = await (await request(path)).json();
    return saved.runs[0]?.status === 'complete' && saved;
  });
  const next = await (await upload('%PDF-1.4\nupdated drawing\n%%EOF')).json();
  assert.notEqual(next.revision, revision);
  const savedPDF = await request(path + '/ink-pdf/' + revision);
  assert.equal(await savedPDF.text(), original);
  assert.equal(
    (await request(base + other.id + '/ink-pdf/' + revision)).status,
    404,
  );
  const refreshed = await (await request(path)).json();
  assert.equal(refreshed.inkPDFRevision, next.revision);
  assert.deepEqual(refreshed.messages[0].inkPage, inkPage);
  assert.equal(
    (
      await request(path + '/runs', {
        ...input,
        inkPage: { ...inkPage, page: 2 },
      })
    ).status,
    409,
  );
  delete input.inkPage;
  assert.deepEqual(seen, jpeg);
  const message = completed.messages[0];
  assert.match(message.imageId, /^[a-f0-9]{64}$/);
  const response = await request(path + '/messages/' + message.id + '/image');
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  assert.equal(
    (await request(base + other.id + '/messages/' + message.id + '/image'))
      .status,
    404,
  );
  const reloaded = new ChatService(
    new NotebookStore(file),
    demoRuntime,
    () => {},
  );
  assert.deepEqual(
    await reloaded.readImage(project.id, parent.id, message.id),
    jpeg,
  );

  assert.equal((await request(base + other.id + '/runs', input)).status, 202);
  const copy = await waitFor(async () => {
    const snapshot = await (await request(base + other.id)).json();
    return snapshot.runs[0]?.status === 'complete' && snapshot;
  });
  assert.equal(copy.messages[0].imageId, message.imageId);
  await service.deleteChat(project.id, parent.id);
  assert.deepEqual(
    await service.readImage(project.id, other.id, copy.messages[0].id),
    jpeg,
  );
  await service.deleteChat(project.id, other.id);
  assert.equal(
    await new NotebookStore(file).readImage(message.imageId),
    undefined,
  );
});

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
    discussions: [],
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

test('Bridge scopes model catalogs and preserves selected settings through retry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: 'models', root, name: 'Model fixture' };
  const denied = { id: 'denied', root, name: 'Denied fixture' };
  const model = {
    id: 'fixture-model',
    label: 'Fixture Model',
    efforts: ['low', 'high'],
    isDefault: true,
  };
  let catalogAvailable = true;
  let received;
  const chats = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    {
      async listModels(cwd) {
        assert.equal(cwd, root);
        if (!catalogAvailable) throw new Error('Catalog disconnected');
        return [model];
      },
      async *stream(_request, controls) {
        received = controls.settings;
        yield 'Settings received.';
      },
    },
    () => {},
    'codex',
  );
  t.after(() => chats.close());
  const chat = await chats.create(project.id);
  const bridge = new BridgeServer({
    token: { value: 'fixture', projectIds: async () => new Set([project.id]) },
    projects: async () => [project, denied],
    chats,
    runtime: 'codex',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const origin = 'http://127.0.0.1:' + port;
  const request = (path, body) =>
    fetch(origin + path, {
      headers: {
        Authorization: 'Bearer fixture',
        'Content-Type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  const base = '/v1/projects/models';
  const runs = base + '/conversations/' + chat.id + '/runs';
  assert.equal((await fetch(origin + base + '/models')).status, 401);
  assert.equal((await request('/v1/projects/denied/models')).status, 404);
  assert.deepEqual(await (await request(base + '/models')).json(), {
    models: [model],
  });
  const input = {
    requestId: 'model-run',
    source: 'Please explain.',
    model: model.id,
    effort: 'high',
  };
  assert.equal(
    (await request(runs, { ...input, model: 'missing' })).status,
    400,
  );
  assert.equal(
    (await request(runs, { ...input, effort: 'unsupported' })).status,
    400,
  );
  assert.equal((await request(runs, input)).status, 202);
  await waitFor(() => received);
  assert.deepEqual(received, {
    harness: 'codex',
    mode: 'ask',
    model: model.id,
    effort: 'high',
  });
  catalogAvailable = false;
  assert.equal((await request(runs, input)).status, 200);
  assert.equal((await request(runs, { ...input, effort: 'low' })).status, 409);
});

test('Bridge PDF reads are scoped, bounded, and confined to regular project files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-pdf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: 'pdf_project', root, name: 'PDF project' };
  const denied = { id: 'denied', root, name: 'Denied project' };
  const pdf = Buffer.from('%PDF-1.4\nfixture');
  await writeFile(join(root, 'paper + draft.PDF'), pdf);
  await writeFile(join(root, 'bad.pdf'), 'plain text');
  await writeFile(join(root, '.hidden.pdf'), pdf);
  await symlink('paper + draft.PDF', join(root, 'link.pdf'));
  const oversized = join(root, 'large.pdf');
  await writeFile(oversized, pdf);
  await truncate(oversized, 32 * 1024 * 1024 + 1);
  const token = 'f'.repeat(64);
  const chats = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    demoRuntime,
    () => {},
    'demo',
  );
  t.after(() => chats.close());
  const bridge = new BridgeServer({
    token: { value: token, projectIds: async () => new Set([project.id]) },
    projects: async () => [project, denied],
    chats,
    runtime: 'demo',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const url = (id, path) =>
    `http://127.0.0.1:${port}/v1/projects/${id}/workspace-pdf?path=${encodeURIComponent(path)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const valid = url(project.id, 'paper + draft.PDF');
  assert.equal((await fetch(valid)).status, 401);
  assert.equal(
    (await fetch(url(denied.id, 'paper + draft.PDF'), { headers })).status,
    404,
  );
  for (const path of [
    'bad.pdf',
    'large.pdf',
    'link.pdf',
    '.hidden.pdf',
    '../outside.pdf',
    'not-text.txt',
  ]) {
    assert.equal((await fetch(url(project.id, path), { headers })).status, 404);
  }
  const recovered = await fetch(valid, { headers });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('content-type'), 'application/pdf');
  assert.equal(recovered.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), pdf);
  const etag = recovered.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const conditional = { ...headers, 'If-None-Match': etag };
  assert.equal((await fetch(valid, { headers: conditional })).status, 304);
  assert.equal(
    (await fetch(url(denied.id, 'paper + draft.PDF'), { headers: conditional }))
      .status,
    404,
  );
  assert.equal(
    (await fetch(url(project.id, 'link.pdf'), { headers: conditional })).status,
    404,
  );
  const updated = Buffer.from('%PDF-1.4\nupdated fixture');
  await writeFile(join(root, 'paper + draft.PDF'), updated);
  const modified = await fetch(valid, { headers: conditional });
  assert.equal(modified.status, 200);
  assert.notEqual(modified.headers.get('etag'), etag);
  assert.deepEqual(Buffer.from(await modified.arrayBuffer()), updated);
});

test('Bridge downloads and document writes enforce project scope and preserve conflicting files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-documents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: 'documents', root, name: 'Documents' };
  const readOnly = { ...project, id: 'read_only' };
  const hidden = { ...project, id: 'hidden' };
  const chats = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    demoRuntime,
    () => {},
    'demo',
  );
  t.after(() => chats.close());
  const bridge = new BridgeServer({
    token: {
      value: 'fixture',
      projectIds: async () => new Set([project.id, readOnly.id]),
    },
    projects: async () => [project, readOnly, hidden],
    canWrite: async (candidate) => candidate.id === project.id,
    chats,
    runtime: 'demo',
  });
  const { port } = await bridge.listen(0);
  t.after(() => bridge.close());
  const request = (
    id,
    route,
    path,
    body,
    type = 'application/json',
    token = 'fixture',
  ) =>
    fetch(
      `http://127.0.0.1:${port}/v1/projects/${id}/${route}?path=${encodeURIComponent(path)}`,
      {
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': type },
        ...(body === undefined
          ? {}
          : {
              method: 'POST',
              body: type === 'application/json' ? JSON.stringify(body) : body,
            }),
      },
    );
  await writeFile(join(root, 'notes.md'), 'starting text');
  await writeFile(join(root, 'binary.bin'), Buffer.from([0, 255, 15]));
  await symlink('notes.md', join(root, 'link'));
  for (const path of ['../notes.md', '.git/config', 'link']) {
    assert.equal(
      (await request(project.id, 'workspace-download', path)).status,
      404,
    );
  }
  assert.equal(
    (await request(hidden.id, 'workspace-download', 'binary.bin')).status,
    404,
  );
  assert.equal(
    (
      await request(
        project.id,
        'workspace-download',
        'binary.bin',
        undefined,
        undefined,
        'invalid',
      )
    ).status,
    401,
  );
  const downloaded = await request(
    readOnly.id,
    'workspace-download',
    'binary.bin',
  );
  assert.equal(
    downloaded.headers.get('content-type'),
    'application/octet-stream',
  );
  assert.deepEqual(
    Buffer.from(await downloaded.arrayBuffer()),
    Buffer.from([0, 255, 15]),
  );
  const first = await (
    await request(project.id, 'workspace-file', 'notes.md')
  ).json();
  assert.equal(first.text, 'starting text');
  assert.match(first.revision, /^[a-f0-9]{64}$/);
  const write = (id, path, revision, text) =>
    request(id, 'workspace-file', path, { revision, text });
  assert.equal(
    (await write(readOnly.id, 'notes.md', first.revision, 'denied')).status,
    403,
  );
  assert.equal(
    (await write(project.id, 'link', first.revision, 'denied')).status,
    400,
  );
  assert.equal(
    (await write(project.id, 'notes.md', 'invalid', 'denied')).status,
    400,
  );
  const saves = await Promise.all([
    write(project.id, 'notes.md', first.revision, 'first draft'),
    write(project.id, 'notes.md', first.revision, 'second draft'),
  ]);
  assert.deepEqual(saves.map((result) => result.status).sort(), [200, 409]);
  const latest = await (
    await request(project.id, 'workspace-file', 'notes.md')
  ).json();
  assert.match(latest.text, /^(first|second) draft$/);
  assert.equal(
    (await write(project.id, 'notes.md', first.revision, 'old draft')).status,
    409,
  );
  assert.equal(
    (await write(project.id, 'notes.md', latest.revision, 'recovered')).status,
    200,
  );
  const pdf = Buffer.from('%PDF-1.4\nannotated');
  const upload = (id, path, bytes) =>
    request(id, 'workspace-pdf', path, bytes, 'application/pdf');
  assert.equal((await upload(readOnly.id, 'annotated.pdf', pdf)).status, 403);
  assert.equal((await upload(project.id, '../annotated.pdf', pdf)).status, 400);
  assert.equal(
    (await upload(project.id, 'annotated.pdf', Buffer.from('invalid'))).status,
    400,
  );
  assert.equal((await upload(project.id, 'annotated.pdf', pdf)).status, 201);
  assert.equal(
    (await upload(project.id, 'annotated.pdf', Buffer.from('%PDF-1.7'))).status,
    409,
  );
  assert.deepEqual(
    Buffer.from(
      await (
        await request(project.id, 'workspace-pdf', 'annotated.pdf')
      ).arrayBuffer(),
    ),
    pdf,
  );
  const identity = async (path, id = project.id) =>
    await (await request(id, 'workspace-file-identity', path)).json();
  const move = (from, destination, identity, id = project.id) =>
    request(id, 'workspace-move', from, { destination, identity });
  const from = 'notes.md';
  const original = await identity(from);
  assert.match(original.identity, /^[a-f0-9]{64}$/);
  assert.equal((await move(from, 'binary.bin', original.identity)).status, 409);
  assert.equal(
    (await move(from, '../outside.md', original.identity)).status,
    400,
  );
  assert.equal(
    (await move(from, 'renamed.md', original.identity, readOnly.id)).status,
    403,
  );
  assert.equal(
    (await move(from, 'renamed.md', original.identity, hidden.id)).status,
    404,
  );
  assert.equal(
    (await request(project.id, 'workspace-file-identity', 'link')).status,
    404,
  );
  await writeFile(join(root, from), 'updated on disk');
  assert.equal((await move(from, 'renamed.md', original.identity)).status, 409);
  const fresh = await identity(from);
  const renamed = await move(from, 'renamed.md', fresh.identity);
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { path: 'renamed.md' });
  assert.equal(
    await readFile(join(root, 'renamed.md'), 'utf8'),
    'updated on disk',
  );
  await assert.rejects(readFile(join(root, from)));
  assert.deepEqual(
    await readFile(join(root, 'binary.bin')),
    Buffer.from([0, 255, 15]),
  );
});

test('Bridge discussions preserve UTF-8 anchors, revisions, nesting, and demo Ask replies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-discussions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notebookPath = join(root, 'notebook.json');
  const project = {
    id: 'discussion_project',
    root,
    name: 'Discussion project',
  };
  const token = 'c'.repeat(64);
  let service = new ChatService(
    new NotebookStore(notebookPath),
    demoRuntime,
    () => {},
    'demo',
  );
  t.after(() => service.close());
  const parent = await service.create(project.id);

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
  let { bridge, request } = await startBridge();
  const projectPath = `/v1/projects/${project.id}`;
  assert.deepEqual(await (await request('/v1/capabilities')).json(), {
    features: [
      'discussions',
      'images',
      'runEvents',
      'runContext',
      'chatTree',
      'recentAnswers',
      'createChat',
      'renameChat',
      'projectFiles',
      'chatFiles',
      'chatInkPDF',
      'projectPDFs',
      'workspaceDownload',
    ],
  });

  const example = 'Let α satisfy \\[x = 2\\].';
  await request(`${projectPath}/conversations/${parent.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'source-run', source: example }),
  });
  await waitFor(
    async () =>
      (await service.list(project.id))[0].turns[0].jobs[0].status ===
      'complete',
  );
  const parentSnapshotPath = `${projectPath}/conversations/${parent.id}`;
  let parentSnapshot = await (await request(parentSnapshotPath)).json();
  const original = parentSnapshot.messages.find(
    (message) => message.role === 'user',
  );
  assert.equal(original.source, example);
  const revisionPath = `${parentSnapshotPath}/messages/${original.id}/revisions/${original.revisionId}`;
  assert.deepEqual(await (await request(revisionPath)).json(), original);

  const discussionPath = `${parentSnapshotPath}/discussions`;
  const anchor = {
    messageId: original.id,
    revisionId: original.revisionId,
    startByte: 4,
    endByte: 24,
  };
  const created = await request(discussionPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(anchor),
  });
  assert.equal(created.status, 201);
  let discussion = await created.json();
  assert.deepEqual(discussion.source, {
    conversationId: parent.id,
    messageId: original.id,
    revisionId: original.revisionId,
    startByte: 4,
    endByte: 24,
    quote: 'α satisfy \\[x = 2\\]',
  });
  const splitByte = await request(discussionPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...anchor, startByte: 5 }),
  });
  assert.equal(splitByte.status, 400);

  const staleRevision = await service.reviseMessage(
    project.id,
    {
      conversationId: parent.id,
      messageId: original.id,
      revisionId: original.revisionId,
    },
    'The current source has changed.',
  );
  assert.equal(staleRevision, undefined);
  assert.deepEqual(await (await request(revisionPath)).json(), original);
  const staleReplay = await request(discussionPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(anchor),
  });
  assert.equal(staleReplay.status, 200);
  assert.equal((await staleReplay.json()).id, discussion.id);
  discussion = await (
    await request(`${projectPath}/conversations/${discussion.id}`)
  ).json();
  assert.equal(discussion.source.quote, 'α satisfy \\[x = 2\\]');

  const discussionRun = await request(
    `${projectPath}/conversations/${discussion.id}/runs`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'discussion-run',
        source: 'Explain this passage.',
      }),
    },
  );
  assert.equal(discussionRun.status, 202);
  await waitFor(async () => {
    const saved = (await service.list(project.id)).find(
      ({ id }) => id === discussion.id,
    );
    return saved?.turns[0]?.jobs[0]?.status === 'complete';
  });
  const savedDiscussion = (await service.list(project.id)).find(
    ({ id }) => id === discussion.id,
  );
  assert.equal(savedDiscussion.turns[0].jobs[0].settings.mode, 'ask');
  assert.match(
    savedDiscussion.turns[0].jobs[0].answer,
    /You asked: Explain this passage/,
  );
  const completedDiscussionSnapshot = await (
    await request(`${projectPath}/conversations/${discussion.id}`)
  ).json();
  assert.ok(
    completedDiscussionSnapshot.messages.some(
      (message) =>
        message.role === 'assistant' &&
        /You asked: Explain this passage/.test(message.source),
    ),
  );

  const nestedQuestion = 'Nested β anchor.';
  await request(`${projectPath}/conversations/${discussion.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'nested-run', source: nestedQuestion }),
  });
  await waitFor(async () => {
    const saved = (await service.list(project.id)).find(
      ({ id }) => id === discussion.id,
    );
    return saved?.turns[1]?.jobs[0]?.status === 'complete';
  });
  const discussionSnapshotPath = `${projectPath}/conversations/${discussion.id}`;
  const discussionSnapshot = await (
    await request(discussionSnapshotPath)
  ).json();
  const nestedMessage = discussionSnapshot.messages.find(
    (message) => message.source === nestedQuestion,
  );
  const nested = await request(discussionSnapshotPath + '/discussions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageId: nestedMessage.id,
      revisionId: nestedMessage.revisionId,
      startByte: 0,
      endByte: Buffer.byteLength(nestedQuestion),
    }),
  });
  assert.equal(nested.status, 201);
  const nestedConversation = await nested.json();
  assert.equal(nestedConversation.source.conversationId, discussion.id);
  assert.equal(nestedConversation.source.quote, nestedQuestion);
  parentSnapshot = await (await request(parentSnapshotPath)).json();
  assert.ok(parentSnapshot.discussions.some(({ id }) => id === discussion.id));
  const refreshedDiscussion = await (
    await request(discussionSnapshotPath)
  ).json();
  assert.ok(
    refreshedDiscussion.discussions.some(
      ({ id }) => id === nestedConversation.id,
    ),
  );

  const wrongConversation = await request(
    `${projectPath}/conversations/${discussion.id}/messages/${original.id}/revisions/${original.revisionId}`,
  );
  assert.equal(wrongConversation.status, 404);
  const wrongRevision = await request(
    `${parentSnapshotPath}/messages/${original.id}/revisions/not-the-revision`,
  );
  assert.equal(wrongRevision.status, 404);

  const concurrentSource = 'Concurrent γ anchor.';
  await request(`${projectPath}/conversations/${parent.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'concurrent-source-run',
      source: concurrentSource,
    }),
  });
  await waitFor(async () => {
    const saved = (await service.list(project.id)).find(
      ({ id }) => id === parent.id,
    );
    return saved?.turns[1]?.jobs[0]?.status === 'complete';
  });
  const currentParent = (await service.list(project.id)).find(
    ({ id }) => id === parent.id,
  );
  const concurrentTurn = currentParent.turns[1];
  const concurrentAnchor = {
    messageId: concurrentTurn.id,
    revisionId: concurrentTurn.revisions?.at(-1)?.id ?? concurrentTurn.id,
    startByte: 0,
    endByte: Buffer.byteLength(concurrentSource),
  };
  const concurrentUrl = `${parentSnapshotPath}/discussions`;
  const concurrentResponses = await Promise.all([
    request(concurrentUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(concurrentAnchor),
    }),
    request(concurrentUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(concurrentAnchor),
    }),
  ]);
  assert.deepEqual(
    concurrentResponses.map(({ status }) => status).sort(),
    [200, 201],
  );
  const concurrentSnapshots = await Promise.all(
    concurrentResponses.map((response) => response.json()),
  );
  assert.equal(concurrentSnapshots[0].id, concurrentSnapshots[1].id);
  const concurrentDiscussionId = concurrentSnapshots[0].id;

  const legacySource = 'Legacy duplicate anchor.';
  await request(`${projectPath}/conversations/${parent.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'legacy-source-run',
      source: legacySource,
    }),
  });
  await waitFor(async () => {
    const saved = (await service.list(project.id)).find(
      ({ id }) => id === parent.id,
    );
    return saved?.turns[2]?.jobs[0]?.status === 'complete';
  });
  const parentAfterLegacy = (await service.list(project.id)).find(
    ({ id }) => id === parent.id,
  );
  const legacyTurn = parentAfterLegacy.turns[2];
  const legacyPassage = {
    conversationId: parent.id,
    messageId: legacyTurn.id,
    revisionId: legacyTurn.revisions?.at(-1)?.id ?? legacyTurn.id,
    start: 0,
    end: legacySource.length,
    quote: legacySource,
  };
  const firstLegacy = await service.createDiscussion(project.id, legacyPassage);
  const secondLegacy = await service.createDiscussion(
    project.id,
    legacyPassage,
  );
  const legacyReplay = await request(concurrentUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageId: legacyPassage.messageId,
      revisionId: legacyPassage.revisionId,
      startByte: 0,
      endByte: Buffer.byteLength(legacySource),
    }),
  });
  assert.equal(legacyReplay.status, 200);
  assert.equal((await legacyReplay.json()).id, firstLegacy.id);
  assert.notEqual(firstLegacy.id, secondLegacy.id);
  const parentWithLegacyChildren = await (
    await request(parentSnapshotPath)
  ).json();
  assert.ok(
    parentWithLegacyChildren.discussions.some(
      ({ id }) => id === firstLegacy.id,
    ),
  );
  assert.ok(
    parentWithLegacyChildren.discussions.some(
      ({ id }) => id === secondLegacy.id,
    ),
  );

  await bridge.close();
  service.close();
  service = new ChatService(
    new NotebookStore(notebookPath),
    demoRuntime,
    () => {},
    'demo',
  );
  ({ request } = await startBridge());
  const restartReplay = await request(concurrentUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(concurrentAnchor),
  });
  assert.equal(restartReplay.status, 200);
  assert.equal((await restartReplay.json()).id, concurrentDiscussionId);
  const afterRestart = (await service.list(project.id)).filter(
    ({ source }) => source?.messageId === concurrentTurn.id,
  );
  assert.equal(afterRestart.length, 1);
});

test('run stream resumes from saved text and exposes the scoped input and activity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-run-events-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: 'project', root, name: 'Disposable project' };
  const finish = Promise.withResolvers();
  const service = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    {
      async *stream(_request, controls) {
        await controls.report({ step: 'Tool started' });
        yield 'Partial';
        await finish.promise;
        await controls.report({
          usage: { input: 19, output: 8, reasoning: 3 },
        });
        yield ' reply.';
      },
    },
    () => {},
  );
  const parent = await service.create(project.id);
  const other = await service.create(project.id);
  const bridge = new BridgeServer({
    token: { value: 'fixture', projectIds: async () => new Set([project.id]) },
    projects: async () => [project],
    chats: service,
    runtime: 'demo',
  });
  const { port } = await bridge.listen();
  t.after(async () => {
    finish.resolve();
    service.close();
    await bridge.close();
  });
  function request(path, body) {
    return fetch('http://127.0.0.1:' + port + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer fixture',
        'content-type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function* events(response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line.startsWith('data: ')) yield JSON.parse(line.slice(6));
      }
    }
  }

  const base = '/v1/projects/project/conversations';
  const path = base + '/' + parent.id;
  const accepted = await request(path + '/runs', {
    requestId: 'stream-test',
    source: 'Show the calculation.',
  });
  assert.equal(accepted.status, 202);
  const { id } = await accepted.json();
  const run = path + '/runs/' + id;
  assert.equal(
    (await request(base + '/' + other.id + '/runs/' + id + '/events')).status,
    404,
  );
  assert.equal(
    (await request(base + '/' + other.id + '/runs/' + id + '/context')).status,
    404,
  );

  let first = '';
  let questionId;
  for await (const event of events(await request(run + '/events'))) {
    first = event.reset ? event.text : first + event.text;
    if (first === 'Partial') {
      assert.equal(event.run.status, 'running');
      assert.deepEqual(event.run.activity.steps, ['Tool started']);
      questionId = event.questionId;
      break;
    }
  }
  assert.equal(first, 'Partial');

  const reconnected = events(await request(run + '/events'));
  const initial = (await reconnected.next()).value;
  assert.equal(initial.reset, true);
  assert.equal(initial.text, 'Partial');
  assert.equal(initial.questionId, questionId);
  finish.resolve();

  let answer = initial.text;
  let final;
  for await (const event of reconnected) {
    answer = event.reset ? event.text : answer + event.text;
    final = event.run;
  }
  assert.equal(answer, 'Partial reply.');
  assert.equal(final.status, 'complete');
  assert.deepEqual(final.activity.usage, {
    input: 19,
    output: 8,
    reasoning: 3,
  });

  const saved = await (await request(run + '/context')).json();
  assert.equal(saved.input, 'Show the calculation.');
  assert.equal(saved.omittedCount, 0);
  assert.equal(saved.hasImage, false);
  const childResponse = await request(path + '/discussions', {
    messageId: questionId,
    revisionId: questionId,
    startByte: 0,
    endByte: 4,
  });
  assert.equal(childResponse.status, 201);
  const child = await childResponse.json();
  const chats = await (await request(base)).json();
  assert.equal(chats.find((chat) => chat.id === parent.id).parentId, undefined);
  assert.equal(chats.find((chat) => chat.id === child.id).parentId, parent.id);
});

test('Bridge links allowed repositories and creates retryable, project-scoped chats', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowed = join(root, 'workspace');
  const repo = join(allowed, 'research repo');
  const outside = join(root, 'outside');
  await mkdir(join(repo, '.git'), { recursive: true });
  await mkdir(join(outside, '.git'), { recursive: true });
  await mkdir(join(allowed, 'ordinary'));
  await mkdir(join(repo, 'notes'));
  await writeFile(join(repo, 'notes', 'α #.tex'), 'hello');
  await writeFile(join(repo, '.env'), 'fixture');
  await writeFile(join(outside, 'outside.txt'), 'outside');
  await symlink(join(outside, 'outside.txt'), join(repo, 'shortcut'));
  await symlink(outside, join(allowed, 'escape'), 'dir');

  const registryFile = join(root, 'projects.json');
  const notebookFile = join(root, 'notebook.json');
  const registry = new ProjectRegistry(registryFile);
  const hidden = await registry.add(outside);
  const service = new ChatService(
    new NotebookStore(notebookFile),
    demoRuntime,
    () => {},
  );
  const bridge = new BridgeServer({
    token: {
      value: 'fixture',
      projectIds: async () =>
        new Set(
          (await registry.list())
            .filter(({ id }) => id !== hidden.id)
            .map(({ id }) => id),
        ),
    },
    projects: () => registry.list(),
    manageNotebook: true,
    removeProject: (id) => registry.remove(id),
    addProject: (path) => registry.add(path, allowed),
    chats: service,
    runtime: 'demo',
  });
  const { port } = await bridge.listen();
  t.after(() => bridge.close());

  const projects = '/v1/projects';
  const request = (address, body, token = 'fixture') =>
    fetch('http://127.0.0.1:' + port + address, {
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });

  const { features } = await (await request('/v1/capabilities')).json();
  assert.ok(features.includes('addProject') && features.includes('createChat'));
  assert.equal((await request(projects, { path: repo }, 'wrong')).status, 401);
  for (const path of [
    outside,
    '../outside',
    'escape',
    'ordinary',
    'missing',
    3,
  ]) {
    assert.equal((await request(projects, { path })).status, 400);
  }
  const registrations = await Promise.all([
    request(projects, { path: repo }),
    request(projects, { path: 'research repo' }),
  ]);
  assert.deepEqual(
    registrations.map(({ status }) => status),
    [200, 200],
  );
  const [project, replay] = await Promise.all(
    registrations.map((response) => response.json()),
  );
  assert.deepEqual(project, replay);
  assert.deepEqual(Object.keys(project).sort(), ['id', 'name']);
  assert.equal(
    (await new ProjectRegistry(registryFile).list()).find(
      ({ id }) => id === project.id,
    ).root,
    repo,
  );

  const workspace = projects + '/' + project.id + '/workspace';
  assert.deepEqual(await (await request(workspace)).json(), [
    { name: 'notes', kind: 'directory' },
  ]);
  const file = workspace + '-file?path=';
  assert.deepEqual(
    await (await request(file + encodeURIComponent('notes/α #.tex'))).json(),
    {
      text: 'hello',
      revision:
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    },
  );
  for (const path of [
    '.env',
    '.git/config',
    'shortcut',
    '../../outside/outside.txt',
  ]) {
    assert.equal((await request(file + encodeURIComponent(path))).status, 404);
  }
  assert.equal((await request(file + 'notes', undefined, 'wrong')).status, 401);
  assert.equal(
    (await request(projects + '/' + hidden.id + '/workspace')).status,
    404,
  );

  const chatPath = (projectId) => projects + '/' + projectId + '/conversations';
  const body = { id: 'd5778698-afcc-481a-b02c-f7d13cbd2d17' };
  assert.equal((await request(chatPath(hidden.id), body)).status, 404);
  assert.equal(
    (await request(chatPath(project.id), body, 'wrong')).status,
    401,
  );
  assert.equal(
    (await request(chatPath(project.id), { id: 'invalid' })).status,
    400,
  );
  const chats = await Promise.all([
    request(chatPath(project.id), body),
    request(chatPath(project.id), body),
  ]);
  assert.deepEqual(
    chats.map(({ status }) => status),
    [200, 200],
  );
  const saved = { id: body.id, title: 'New chat' };
  assert.deepEqual(
    await Promise.all(chats.map((response) => response.json())),
    [saved, saved],
  );
  assert.deepEqual(await (await request(chatPath(project.id))).json(), [saved]);

  const conversation = chatPath(project.id) + '/' + body.id;
  assert.deepEqual((await (await request(conversation)).json()).messages, []);
  const rename = conversation + '/rename';
  assert.ok(features.includes('renameChat'));
  for (const title of [
    '',
    '  ',
    'line\nbreak',
    'bad\u0000',
    '𐐀'.repeat(61),
    42,
  ]) {
    assert.equal((await request(rename, { title })).status, 400);
  }
  assert.equal(
    (await request(rename, { title: 'Denied' }, 'wrong')).status,
    401,
  );
  assert.equal(
    (
      await request(chatPath(hidden.id) + '/' + body.id + '/rename', {
        title: 'Denied',
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(chatPath(project.id) + '/missing/rename', {
        title: 'Missing',
      })
    ).status,
    404,
  );
  const renamed = { id: saved.id, title: 'Étude notes' };
  const result = await request(rename, { title: '  Étude notes  ' });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), renamed);
  assert.deepEqual(await (await request(chatPath(project.id))).json(), [
    renamed,
  ]);
  const firstRun = await request(conversation + '/runs', {
    requestId: 'renamed-first-message',
    source: 'Keep the title',
  });
  assert.equal(firstRun.status, 202);
  const run = await firstRun.json();
  await waitFor(async () => {
    const snapshot = await (await request(conversation)).json();
    return snapshot.runs.some(
      ({ id, status }) => id === run.id && status === 'complete',
    );
  });
  const reopened = new ChatService(
    new NotebookStore(notebookFile),
    demoRuntime,
    () => {},
  );
  assert.equal(
    (await reopened.create(project.id, body.id)).title,
    renamed.title,
  );
  const [active] = await (await request(chatPath(project.id))).json();
  assert.equal(active.id, saved.id);
  assert.ok(Number.isFinite(active.lastActivity));
  assert.ok(Math.abs(active.lastActivity - Date.now() / 1000) < 60);
  assert.equal((await reopened.list(project.id)).length, 1);
  assert.ok(features.includes('chatFiles'));
  const link = { path: 'notes/α #.tex', line: 1 };
  for (const invalid of [
    { path: '../outside/outside.txt' },
    { path: '.env' },
    { ...link, line: 0 },
    { ...link, page: 1 },
  ]) {
    assert.equal((await request(conversation + '/files', invalid)).status, 400);
  }
  assert.equal(
    (await request(conversation + '/files', { path: 'shortcut' })).status,
    404,
  );
  assert.equal(
    (await request(chatPath(hidden.id) + '/' + saved.id + '/files', link))
      .status,
    404,
  );
  for (let count = 0; count < 2; count++) {
    const linked = await request(conversation + '/files', link);
    assert.equal(linked.status, 200);
    assert.deepEqual(await linked.json(), [link]);
  }
  assert.deepEqual((await (await request(conversation)).json()).files, [link]);
  const reopenedLinks = new ChatService(
    new NotebookStore(notebookFile),
    demoRuntime,
    () => {},
  );
  assert.deepEqual((await reopenedLinks.list(project.id))[0].files, [link]);

  assert.ok(
    features.includes('deleteChat') && features.includes('removeProject'),
  );
  const projectPath = projects + '/' + project.id;
  const deleteChat = conversation + '/delete';
  assert.equal((await request(deleteChat, {}, 'wrong')).status, 401);
  assert.equal(
    (await request(projects + '/' + hidden.id + '/remove', {})).status,
    404,
  );
  const snapshot = await (await request(conversation)).json();
  const message = snapshot.messages[0];
  const branch = async (startByte, endByte) => {
    const response = await request(conversation + '/discussions', {
      messageId: message.id,
      revisionId: message.revisionId,
      startByte,
      endByte,
    });
    assert.ok(response.ok);
    return (await response.json()).id;
  };
  const deletedBranch = await branch(0, 4);
  const keptBranch = await branch(5, 8);
  const resultDelete = await request(
    chatPath(project.id) + '/' + deletedBranch + '/delete',
    {},
  );
  assert.deepEqual(await resultDelete.json(), { deleted: [deletedBranch] });
  const kept = await (await request(chatPath(project.id))).json();
  assert.deepEqual(
    kept.map(({ id }) => id).sort(),
    [saved.id, keptBranch].sort(),
  );
  assert.equal((await request(deleteChat, {}, 'wrong')).status, 401);
  const removed = await request(projectPath + '/remove', {});
  assert.deepEqual(await removed.json(), { id: project.id });
  assert.equal((await request(conversation)).status, 404);
  assert.equal(await readFile(join(repo, 'notes', 'α #.tex'), 'utf8'), 'hello');
  const relinked = await (await request(projects, { path: repo })).json();
  assert.equal(relinked.id, project.id);
  assert.equal((await request(conversation)).status, 200);
  const deleted = await (await request(deleteChat, {})).json();
  assert.deepEqual(deleted.deleted.sort(), [saved.id, keptBranch].sort());
  assert.deepEqual(await (await request(chatPath(project.id))).json(), []);
});

test('Bridge write runs require scoped opt-in and can be stopped without changing the saved permission', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-bridge-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = [
    { id: 'allowed', root, name: 'Fixture' },
    { id: 'denied', root, name: 'Unavailable' },
  ];
  const seen = [];
  const chats = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    {
      async *stream(request, controls) {
        seen.push(controls.settings);
        if (controls.settings.projectWriteOnly) {
          await writeFile(join(request.cwd, 'written.txt'), 'fixture');
          await setTimeout(10_000, undefined, { signal: controls.signal });
        }
        yield 'Fixture response.';
      },
    },
    () => {},
    'codex',
  );
  const a = await chats.create('allowed');
  const b = await chats.create('denied');
  const bridge = new BridgeServer({
    token: {
      value: 'fixture',
      projectIds: async () => new Set(['allowed', 'denied']),
    },
    projects: async () => projects,
    canWrite: async (project) => project.id === 'allowed',
    chats,
    runtime: 'codex',
  });
  const { port } = await bridge.listen();
  t.after(() => {
    chats.close();
    return bridge.close();
  });
  const base = 'http://127.0.0.1:' + port + '/v1/projects/';
  const request = (path, body, token = 'fixture') =>
    fetch(base + path, {
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  const payload = { requestId: 'bridge-write', source: 'Write a fixture' };
  const chat = 'allowed/conversations/' + a.id;
  const other = 'denied/conversations/' + b.id;
  assert.deepEqual(await (await request('allowed/capabilities')).json(), {
    features: [
      'workspaceCreate',
      'workspaceEdit',
      'workspaceSavePDF',
      'workspaceMove',
      'projectWriteRuns',
    ],
  });
  assert.deepEqual(await (await request('denied/capabilities')).json(), {
    features: [],
  });
  assert.equal(
    (await request(chat + '/runs/write', payload, 'invalid')).status,
    401,
  );
  assert.equal((await request(other + '/runs/write', payload)).status, 403);
  assert.equal((await request(other + '/runs', payload)).status, 202);
  const accepted = await request(chat + '/runs/write', payload);
  assert.equal(accepted.status, 202);
  const run = await accepted.json();
  assert.equal(run.projectWrite, true);
  assert.equal((await request(chat + '/runs/write', payload)).status, 200);
  assert.equal((await request(chat + '/runs', payload)).status, 409);
  await waitFor(
    async () =>
      (await readFile(join(root, 'written.txt'), 'utf8').catch(() => '')) ===
      'fixture',
  );
  assert.ok(
    seen.some(
      ({ mode, projectWriteOnly }) => mode === 'agent' && projectWriteOnly,
    ),
  );
  assert.ok(
    seen.some(
      ({ mode, projectWriteOnly }) => mode === 'ask' && !projectWriteOnly,
    ),
  );
  assert.equal(
    (await request(other + '/runs/' + run.id + '/stop', {})).status,
    404,
  );
  assert.equal(
    (await request(chat + '/runs/' + run.id + '/stop', {})).status,
    200,
  );
  await waitFor(async () => {
    const snapshot = await (await request(chat)).json();
    return snapshot.runs[0]?.status === 'interrupted';
  });
  assert.equal(
    (await request(chat + '/runs/' + run.id + '/stop', {})).status,
    200,
  );
});

test('Folder picker links ordinary folders and uses exclusive, scoped creation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'resos-folder-picker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, 'shared');
  const outside = join(root, 'outside');
  await mkdir(shared);
  await mkdir(outside);
  await mkdir(join(shared, '.private'));
  await symlink(outside, join(shared, 'escape'), 'dir');
  const registry = new ProjectRegistry(join(root, 'projects.json'));
  const hidden = await registry.add(outside);
  const chats = new ChatService(
    new NotebookStore(join(root, 'notebook.json')),
    demoRuntime,
    () => {},
  );
  let writable = true;
  const bridge = new BridgeServer({
    token: {
      value: 'fixture',
      projectIds: async () =>
        new Set((await registry.list()).map(({ id }) => id)),
    },
    projects: () => registry.list(),
    folderPicker: {
      root: shared,
      addFolder: (path) => registry.add(path, shared, false),
      canCreate: async () => writable,
    },
    canWrite: async (project) => writable && project.id !== hidden.id,
    chats,
    runtime: 'demo',
  });
  const { port } = await bridge.listen();
  t.after(() => bridge.close());
  const request = (path, body, token = 'fixture') =>
    fetch('http://127.0.0.1:' + port + '/v1/' + path, {
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  const folder = { path: '', name: 'Research + notes', kind: 'directory' };
  assert.equal((await request('folders', folder, 'wrong')).status, 401);
  assert.deepEqual(await (await request('folders')).json(), []);
  assert.equal((await request('folders?path=escape')).status, 404);
  assert.equal(
    (await request('folders/project', { path: 'escape' })).status,
    404,
  );
  assert.equal(
    (await request('folders/project', { path: '../outside' })).status,
    400,
  );
  assert.equal(
    (await request('folders', { ...folder, kind: 'file' })).status,
    400,
  );
  assert.equal((await request('folders', folder)).status, 201);
  assert.equal((await request('folders', folder)).status, 409);
  assert.deepEqual(await (await request('folders')).json(), [
    { name: folder.name, kind: 'directory' },
  ]);
  const linked = { path: folder.name };
  const project = await (await request('folders/project', linked)).json();
  assert.equal(project.name, folder.name);
  assert.deepEqual(
    await (await request('folders/project', linked)).json(),
    project,
  );

  const files = 'projects/' + project.id + '/workspace';
  const input = { path: '', name: 'α notes.tex', kind: 'file' };
  assert.equal(
    (await request('projects/' + hidden.id + '/workspace', input)).status,
    403,
  );
  assert.equal((await request(files, { ...input, path: '..' })).status, 400);
  assert.equal((await request(files, { ...input, name: '.env' })).status, 400);
  assert.equal(
    (await request(files, { ...input, name: 'folder/file' })).status,
    400,
  );
  const writes = await Promise.all([
    request(files, input),
    request(files, input),
  ]);
  assert.deepEqual(writes.map(({ status }) => status).sort(), [201, 409]);
  const original = join(shared, folder.name, input.name);
  assert.equal(await readFile(original, 'utf8'), '');
  await writeFile(original, 'existing contents');
  assert.equal((await request(files, input)).status, 409);
  assert.equal(await readFile(original, 'utf8'), 'existing contents');
  await symlink(outside, join(shared, folder.name, 'escape'), 'dir');
  assert.equal(
    (await request(files, { ...input, path: 'escape' })).status,
    400,
  );
  writable = false;
  assert.equal((await request('folders', folder)).status, 403);
  assert.equal((await request(files, input)).status, 403);
});

test(
  'Codex bridge reconnects to skills, activity, queue and requests and enforces live control scope',
  { timeout: 15_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'resos-live-bridge-'));
    const project = { id: 'allowed', root, name: 'Activity test' };
    const runtime = new CodexRuntime(
      fileURLToPath(
        new URL('./fixtures/codex-app-server.mjs', import.meta.url),
      ),
    );
    const notebookPath = join(root, 'notebook.json');
    const service = new ChatService(
      new NotebookStore(notebookPath),
      runtime,
      () => {},
      'codex',
    );
    const chat = await service.create(project.id);
    const otherChat = await service.create(project.id);
    let canWrite = false;
    const bridge = new BridgeServer({
      token: {
        value: 'fixture',
        projectIds: async () => new Set([project.id]),
      },
      projects: async () => [project, { ...project, id: 'denied' }],
      canWrite: async () => canWrite,
      chats: service,
      runtime: 'codex',
    });
    const { port } = await bridge.listen();
    t.after(async () => {
      service.close();
      await bridge.close();
      runtime.close();
      await rm(root, { recursive: true, force: true });
    });
    const get = (path, body, token = 'fixture') =>
      fetch('http://127.0.0.1:' + port + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(4_000),
      });
    const json = async (path, body) => {
      const response = await get(path, body);
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    };
    const base = '/v1/projects/allowed/conversations/' + chat.id;
    const capabilities = await json('/v1/capabilities');
    for (const name of [
      'projectSkills',
      'structuredRunActivity',
      'runSteering',
      'queuedFollowUps',
      'pendingRunRequests',
    ])
      assert.ok(capabilities.features.includes(name));
    assert.equal((await get('/v1/projects/denied/skills')).status, 404);
    assert.equal(
      (await get('/v1/projects/allowed/skills', undefined, 'invalid')).status,
      401,
    );
    const { skills } = await json('/v1/projects/allowed/skills');
    assert.ok(skills.every((skill) => !('path' in skill)));
    assert.equal(skills[1].enabled, false);
    const skillIds = [skills[0].id];
    const submit = (requestId, source, more = {}) =>
      get(base + '/runs', { requestId, source, ...more });
    assert.equal(
      (await submit('bad', 'live-controls', { skillIds: ['../../SKILL.md'] }))
        .status,
      400,
    );
    assert.equal(
      (await submit('disabled', 'live-controls', { skillIds: [skills[1].id] }))
        .status,
      400,
    );
    const first = await (
      await submit('initial', 'live-controls', { skillIds })
    ).json();
    const state = () => json(base + '?liveControls=1');
    const submitQueued = () =>
      submit('next', 'queued follow-up', { queueNext: true });
    const running = await waitFor(async () => {
      const snap = await state();
      return snap.pendingRequests.questions.length &&
        snap.runs[0].activity?.diff
        ? snap
        : undefined;
    });
    const runURL = base + '/runs/' + first.id;
    const events = async () => {
      const stream = await get(runURL + '/events?liveControls=1');
      const reader = stream.body.getReader();
      try {
        let buffer = '';
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done)
            assert.fail('The stream ended before publishing its snapshot.');
          buffer += decoder.decode(value, { stream: true });
          const frame = buffer.match(/^data: (.*)\n\n/m);
          if (frame) return JSON.parse(frame[1]);
        }
      } finally {
        await reader.cancel();
      }
    };
    const initial = await events();
    assert.match(initial.run.activity.items[0].output, /live-output/);
    assert.doesNotMatch(JSON.stringify(initial), /my-private-fixture-value/);
    assert.equal(initial.run.canSteer, true);
    assert.equal((await submitQueued()).status, 202);
    assert.equal((await submitQueued()).status, 200);
    const reconnected = await events();
    assert.equal(reconnected.reset, true);
    assert.deepEqual(reconnected.run.activity, initial.run.activity);
    assert.deepEqual(reconnected.pendingRequests, initial.pendingRequests);
    const afterReconnect = await state();
    assert.equal(afterReconnect.runs[1].queueNext, true);
    assert.equal(afterReconnect.runs[1].status, 'queued');
    assert.equal(
      afterReconnect.messages.find(
        ({ id }) => id === afterReconnect.runs[1].questionId,
      )?.source,
      'queued follow-up',
    );
    const oldClient = await json(base);
    assert.equal('pendingRequests' in oldClient, false);
    assert.equal('turnId' in oldClient.runs[0], false);
    assert.equal('items' in oldClient.runs[0].activity, false);

    const question = running.pendingRequests.questions[0];
    assert.equal(question.canAnswer, true);
    assert.equal(running.pendingRequests.approvals.length, 0);
    const requestPath = base + '/requests/' + question.id;
    assert.equal(
      (
        await get(requestPath.replace(chat.id, otherChat.id), {
          answers: { color: 'Blue' },
        })
      ).status,
      409,
    );
    assert.equal(
      (await get(requestPath, { answers: { color: 'invalid choice' } })).status,
      400,
    );
    assert.equal(
      (await get(requestPath, { answers: { color: 'Blue' } })).status,
      200,
    );
    assert.equal(
      (await get(requestPath, { answers: { color: 'Blue' } })).status,
      409,
    );
    const steering = {
      source: 'steered in place',
      requestId: 'steer-one',
      expectedTurnId: initial.run.turnId,
    };
    assert.deepEqual(
      await (
        await get(runURL + '/steer', {
          ...steering,
          expectedTurnId: 'expired-turn',
        })
      ).json(),
      { status: 'ended' },
    );
    assert.deepEqual(await json(runURL + '/steer', steering), {
      status: 'accepted',
    });
    await waitFor(async () => (await state()).runs[1]?.status === 'complete');
    assert.deepEqual(await json(runURL + '/steer', steering), {
      status: 'accepted',
    });
    assert.equal(
      (await get(runURL + '/steer', { ...steering, source: 'different text' }))
        .status,
      409,
    );
    const finished = await state();
    assert.equal(finished.runs[0].steering.length, 1);
    assert.equal(finished.runs[0].activity.items[0].exitCode, 0);
    assert.doesNotMatch(
      await readFile(notebookPath, 'utf8'),
      /my-private-fixture-value/,
    );

    const race = await (
      await submit('race', 'steering-race', { skillIds })
    ).json();
    const ready = await waitFor(async () =>
      (await state()).runs.find(
        ({ id, canSteer }) => id === race.id && canSteer,
      ),
    );
    const late = await get(base + '/runs/' + race.id + '/steer', {
      source: 'Keep this draft',
      requestId: 'too-late',
      expectedTurnId: ready.turnId,
    });
    assert.equal(late.status, 409);
    assert.deepEqual(await late.json(), { status: 'ended' });
    assert.doesNotMatch(JSON.stringify(await state()), /Keep this draft/);

    await service.send(
      project,
      otherChat.id,
      'live-controls',
      'desktop',
      [],
      [],
      {
        lookupEnabled: false,
        skillIds,
        settings: { harness: 'codex', mode: 'agent' },
      },
    );
    const desktop = base.replace(chat.id, otherChat.id);
    const pending = await waitFor(async () => {
      const snap = await json(desktop + '?liveControls=1');
      return snap.pendingRequests.approvals.length &&
        snap.pendingRequests.questions.length
        ? snap
        : undefined;
    });
    const agentRun = pending.runs[0];
    const approvalPath =
      desktop + '/requests/' + pending.pendingRequests.approvals[0].id;
    assert.equal(agentRun.canSteer, false);
    assert.equal(pending.pendingRequests.questions[0].canAnswer, false);
    assert.equal((await get(approvalPath, { accept: false })).status, 403);
    canWrite = true;
    assert.equal((await get(approvalPath, { accept: true })).status, 403);
    assert.equal(
      (
        await get(desktop + '/runs/' + agentRun.id + '/steer', {
          ...steering,
          expectedTurnId: agentRun.turnId,
        })
      ).status,
      403,
    );
    assert.equal((await get(approvalPath, { accept: false })).status, 200);
    assert.equal((await get(approvalPath, { accept: false })).status, 409);
    await service.stop(project.id, agentRun.id);
    await waitFor(
      async () =>
        (await json(desktop + '?liveControls=1')).runs[0].status ===
        'interrupted',
    );
    const stopped = await json(desktop + '?liveControls=1');
    assert.deepEqual(stopped.pendingRequests, { approvals: [], questions: [] });
    assert.equal(
      (
        await get(
          desktop + '/requests/' + pending.pendingRequests.questions[0].id,
          { answers: { color: 'Blue' } },
        )
      ).status,
      409,
    );
  },
);
