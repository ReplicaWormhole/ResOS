#!/usr/bin/env node
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const threadId = 'fixture-thread';
const turnId = 'fixture-turn';
let action;
let stage = 0;
let lookupEnabled = false;
let requestedModel;
let requestedEffort;
let scoped = false;
let threadApprovalPolicy;
let ask = false;
const flags = process.argv.slice(2);
const fixtureModel = (
  model,
  displayName,
  efforts,
  defaultReasoningEffort,
  isDefault,
) => ({
  model,
  displayName,
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
    reasoningEffort,
  })),
  defaultReasoningEffort,
  isDefault,
  inputModalities: ['text'],
});
function notify(method, params) {
  send({ method, params: { threadId, turnId, ...params } });
}
function completed(status) {
  send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status } },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      assert.equal(stage++, 0);
      lookupEnabled = params.capabilities?.experimentalApi === true;
      send({ id, result: {} });
      break;
    case 'initialized':
      assert.equal(stage++, 1);
      break;
    case 'account/read':
      send({ id, result: { account: { type: 'chatgpt' } } });
      break;
    case 'app/installed':
      assert.equal(params.forceRefresh, false);
      assert.ok(flags.includes('features.apps=false'));
      send({
        id,
        result: {
          apps: [
            {
              id: 'app-fixture',
              runtimeName: 'Fixture app',
              enabled: false,
              callable: false,
            },
          ],
        },
      });
      break;
    case 'plugin/installed':
      assert.ok(flags.includes('features.plugins=false'));
      send({
        id,
        result: {
          marketplaces: [
            {
              plugins: [
                {
                  id: 'plugin-fixture',
                  name: 'Fixture plugin',
                  installed: true,
                },
              ],
            },
          ],
        },
      });
      break;
    case 'mcpServerStatus/list':
      assert.ok(flags.includes('mcp_servers.fixture.enabled=false'));
      send({
        id,
        result: {
          data: [{ name: 'fixture', authStatus: 'notLoggedIn' }],
          nextCursor: null,
        },
      });
      break;
    case 'skills/list':
      assert.deepEqual(params.cwds, [process.cwd()]);
      send({
        id,
        result: {
          data: [
            {
              cwd: process.cwd(),
              skills: [
                {
                  name: 'fixture-skill',
                  description: 'Run the fixture check',
                  enabled: true,
                  path: join(
                    process.cwd(),
                    '.agents/skills/fixture-skill/SKILL.md',
                  ),
                },
                {
                  name: 'disabled-skill',
                  description: 'Disabled for test',
                  enabled: false,
                  path: join(
                    process.cwd(),
                    '.agents/skills/disabled-skill/SKILL.md',
                  ),
                },
              ],
              errors: [],
            },
          ],
        },
      });
      break;
    case 'model/list':
      assert.equal(params.includeHidden, false);
      send({
        id,
        result:
          params.cursor === 'next'
            ? {
                data: [
                  fixtureModel(
                    'fixture-b',
                    'Fixture B',
                    ['high'],
                    'high',
                    false,
                  ),
                ],
                nextCursor: null,
              }
            : {
                data: [
                  fixtureModel(
                    'fixture-a',
                    'Fixture A',
                    ['low', 'medium'],
                    'medium',
                    true,
                  ),
                  {
                    ...fixtureModel('hidden', 'Hidden model', [], null, false),
                    hidden: true,
                  },
                  {
                    ...fixtureModel(
                      'image-only',
                      'Image model',
                      [],
                      null,
                      false,
                    ),
                    inputModalities: ['image'],
                  },
                ],
                nextCursor: 'next',
              },
      });
      break;
    case 'config/read': {
      const features = Object.fromEntries(
        flags
          .filter((arg) => /^features\.[a-z_]+=false$/.test(arg))
          .map((arg) => [arg.slice(9, -6), false]),
      );
      assert.equal(params.cwd, process.cwd());
      scoped = true;
      send({
        id,
        result: {
          config: {
            features,
            web_search: flags.includes('web_search="live"')
              ? 'live'
              : flags.includes('web_search="disabled"')
                ? 'disabled'
                : 'cached',
            mcp_servers: {
              fixture: {
                enabled: !flags.includes('mcp_servers.fixture.enabled=false'),
              },
            },
          },
        },
      });
      break;
    }
    case 'thread/start':
      assert.equal(stage++, 2);
      assert.equal(params.ephemeral, true);
      ask = params.sandbox === 'read-only';
      assert.equal(params.sandbox, ask ? 'read-only' : 'workspace-write');
      threadApprovalPolicy = params.approvalPolicy;
      assert.ok(
        ask
          ? threadApprovalPolicy === 'never'
          : ['never', 'on-request'].includes(threadApprovalPolicy),
      );
      requestedModel = params.model;
      requestedEffort = params.config?.model_reasoning_effort;
      if (scoped) {
        assert.ok(flags.includes('mcp_servers.fixture.enabled=false'));
        assert.ok(
          flags.includes(
            threadApprovalPolicy === 'never'
              ? 'web_search="live"'
              : 'web_search="disabled"',
          ),
        );
      }
      assert.equal(params.approvalsReviewer, 'user');
      assert.equal(params.cwd, process.cwd());
      if (params.dynamicTools) {
        assert.equal(lookupEnabled, true);
        assert.equal(params.dynamicTools[0].name, 'resos_search_notebook');
        assert.equal(params.dynamicTools[0].type, 'function');
      } else assert.equal(params.dynamicTools, undefined);
      send({
        id,
        result: {
          thread: { id: threadId },
          ...(scoped
            ? {
                model: requestedModel ?? 'fixture-a',
                reasoningEffort: requestedEffort ?? 'medium',
                cwd: process.cwd(),
                approvalPolicy: params.approvalPolicy,
                sandbox: { type: ask ? 'readOnly' : 'workspaceWrite' },
              }
            : {}),
        },
      });
      break;
    case 'turn/start': {
      assert.equal(stage++, 3);
      if (ask)
        assert.deepEqual(params.sandboxPolicy, {
          type: 'readOnly',
          networkAccess: false,
        });
      else
        assert.deepEqual(params.sandboxPolicy.writableRoots, [process.cwd()]);
      assert.equal(
        params.sandboxPolicy.networkAccess,
        !ask && threadApprovalPolicy === 'never',
      );
      assert.equal(params.approvalPolicy, threadApprovalPolicy);
      if (!ask) {
        assert.equal(params.sandboxPolicy.excludeTmpdirEnvVar, true);
        assert.equal(params.sandboxPolicy.excludeSlashTmp, true);
      }
      assert.equal(params.model, requestedModel);
      assert.equal(params.effort, requestedEffort);
      action = params.input[0].text;
      const messages = [{ id, result: { turn: { id: turnId } } }];
      messages.push({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'wrong',
          turnId,
          itemId: 'foreign',
          delta: 'foreign',
        },
      });
      messages.push({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'message', delta: 'partial ' },
      });
      if (action === 'saved lookup payload') {
        assert.equal(lookupEnabled, true);
        for (const [id, scope] of [
          ['foreign-lookup', { threadId: 'foreign', turnId }],
          ['other-turn-lookup', { threadId, turnId: 'other' }],
          ['lookup', { threadId, turnId }],
        ])
          messages.push({
            id,
            method: 'item/tool/call',
            params: {
              ...scope,
              tool: 'resos_search_notebook',
              namespace: null,
              arguments: { query: 'fixture' },
            },
          });
      }
      // Pipe reads may combine a reply and its immediate tool requests.
      process.stdout.write(
        messages.map((message) => JSON.stringify(message)).join('\n') + '\n',
      );
      if (
        ['configured ask', 'configured agent', 'configured project'].includes(
          action,
        )
      ) {
        assert.equal(ask, action === 'configured ask');
        assert.equal(
          threadApprovalPolicy,
          action === 'configured agent' ? 'on-request' : 'never',
        );
        assert.equal(scoped, true);
        assert.equal(requestedModel, 'fixture-b');
        assert.equal(requestedEffort, 'high');
        send({
          id: 'scoped-approval',
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId,
            turnId,
            command: 'write fixture',
            cwd: process.cwd(),
          },
        });
      }
      if (
        action.endsWith('live-controls') ||
        action.endsWith('steering-race')
      ) {
        assert.deepEqual(params.input[1], {
          type: 'skill',
          name: 'fixture-skill',
          path: join(process.cwd(), '.agents/skills/fixture-skill/SKILL.md'),
        });
        assert.match(action, /^\$fixture-skill/);
        notify('thread/tokenUsage/updated', {
          tokenUsage: {
            total: {
              inputTokens: 100,
              outputTokens: 20,
              reasoningOutputTokens: 5,
            },
          },
        });
        notify('item/reasoning/summaryTextDelta', {
          delta: 'Checking fixture output.\n',
        });
        notify('turn/plan/updated', {
          plan: [{ step: 'Check fixture', status: 'inProgress' }],
        });
        notify('item/started', {
          item: {
            id: 'cmd',
            type: 'commandExecution',
            command: 'printf fixture',
            status: 'inProgress',
          },
        });
        notify('item/commandExecution/outputDelta', {
          itemId: 'cmd',
          delta: 'live-output\nAPI_',
        });
        notify('item/commandExecution/outputDelta', {
          itemId: 'cmd',
          delta: 'TOKEN=my-private-fixture-value\n',
        });
        if (!ask)
          writeFileSync(
            join(process.cwd(), 'activity-fixture.txt'),
            'fixture\n',
          );
        notify('item/started', {
          item: {
            id: 'files',
            type: 'fileChange',
            status: 'inProgress',
            changes: [{ path: 'activity-fixture.txt', diff: '+fixture' }],
          },
        });
        notify('turn/diff/updated', {
          diff: '+++ b/activity-fixture.txt\n+fixture',
        });
        if (action.endsWith('live-controls')) {
          send({
            id: 'question',
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId,
              questions: [
                {
                  id: 'color',
                  header: 'Color',
                  question: 'Which color?',
                  isOther: false,
                  isSecret: false,
                  options: [{ label: 'Blue', description: 'Use blue' }],
                },
              ],
            },
          });
          send({
            id: 'approval-decline',
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId,
              turnId,
              command: 'check external directory',
              cwd: process.cwd(),
            },
          });
        }
      } else if (action.endsWith('queued follow-up')) {
        assert.match(action, /steered in place/);
        assert.match(action, /assistant after steering/);
        notify('item/agentMessage/delta', {
          itemId: 'message',
          delta: 'finished follow-up',
        });
        completed('completed');
      }
      if (action.endsWith('\n\nreview')) {
        const [notice, data, label, question] = action.split('\n\n');
        assert.match(notice, /reference data/);
        assert.equal(label, 'Current user message:');
        assert.equal(question, 'review');
        assert.equal(JSON.parse(data).excerpts[0].text, 'captured TeX');
        assert.equal(JSON.parse(data).excerpts[0].unsaved, true);
        assert.deepEqual(JSON.parse(data).fileSource, { path: 'notes.tex' });
        assert.equal(JSON.parse(data).passages[0].quote, 'Pinned text');
        send({
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: {
              id: 'edit',
              type: 'fileChange',
              changes: [{ path: 'notes.txt', diff: '+fixture' }],
            },
          },
        });
        send({
          id: 'approval',
          method: 'item/fileChange/requestApproval',
          params: { threadId, turnId, itemId: 'edit' },
        });
      }
      break;
    }
    case 'turn/steer':
      assert.equal(params.threadId, threadId);
      assert.equal(params.expectedTurnId, turnId);
      assert.ok(params.clientUserMessageId);
      if (action.endsWith('steering-race')) {
        completed('completed');
        send({ id, error: { code: -32600, message: 'No active turn' } });
      } else {
        assert.equal(params.input[0].text, 'steered in place');
        send({ id, result: { turnId } });
        notify('item/completed', {
          item: {
            id: 'cmd',
            type: 'commandExecution',
            command: 'printf fixture',
            status: 'completed',
            exitCode: 0,
            aggregatedOutput:
              'live-output\nAPI_TOKEN=my-private-fixture-value\n',
          },
        });
        notify('item/agentMessage/delta', {
          itemId: 'message',
          delta: 'assistant after steering',
        });
        completed('completed');
      }
      break;
    case 'turn/interrupt':
      assert.deepEqual(params, { threadId, turnId });
      send({ id, result: {} });
      completed('interrupted');
      break;
    default:
      if (id === 'approval-decline') {
        assert.equal(result.decision, 'decline');
        break;
      }
      if (id === 'question') {
        assert.deepEqual(result.answers, { color: { answers: ['Blue'] } });
        notify('serverRequest/resolved', { requestId: id });
        break;
      }
      if (id === 'foreign-lookup' || id === 'other-turn-lookup') {
        assert.equal(result.success, false);
        break;
      }
      if (id === 'lookup') {
        assert.equal(result.success, true);
        assert.equal(
          JSON.parse(result.contentItems[0].text)[0].excerpt,
          'fixture result',
        );
        completed('completed');
        break;
      }
      if (id === 'scoped-approval') {
        assert.equal(
          result.decision,
          threadApprovalPolicy === 'never' ? 'decline' : 'accept',
        );
        send({
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: 'message',
            delta: ask
              ? 'read-only'
              : threadApprovalPolicy === 'never'
                ? 'project write, escalation declined'
                : 'agent approved',
          },
        });
        completed('completed');
        break;
      }
      assert.equal(id, 'approval');
      assert.equal(result.decision, 'accept');
      send({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'message', delta: 'approved' },
      });
      completed('completed');
  }
}
