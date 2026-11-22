/* global Buffer, fetch */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TextDecoder } from 'node:util';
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
  assert.equal((await request(path + '/runs', input)).status, 202);
  assert.equal((await request(path + '/runs', input)).status, 200);
  assert.equal(
    (await request(path + '/runs', { ...input, imageJPEG: undefined })).status,
    409,
  );
  const completed = await waitFor(async () => {
    const saved = await (await request(path)).json();
    return saved.runs[0]?.status === 'complete' && saved;
  });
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
    features: ['discussions', 'images', 'runEvents', 'runContext', 'chatTree'],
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
