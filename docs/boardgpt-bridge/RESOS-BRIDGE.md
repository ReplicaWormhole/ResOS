# ResOS Bridge v1

The first integration loads an existing ResOS conversation on iPad, posts a text question to that conversation, and displays the reply saved by ResOS. ResOS runs Codex on Ubuntu using the host's existing ChatGPT sign-in.

## Ownership and parallel work

- **BoardGPT repo on Mac.** Own this versioned wire contract, the shared fixture, and the Swift client. Implement the chat UI against the fixture while the host adapter is in development.
- **ResOS repo on Ubuntu.** Own the authenticated bridge. Adapt existing project, notebook, and job operations to the wire contract. Keep the Electron IPC interface and its internal types inside ResOS.
- **Cross-repo changes.** Use the BoardGPT commit that contains the contract as the reference in both implementation tasks. A proposed protocol change goes in a BoardGPT diff with a matching fixture update. The ResOS task links its matching commit and reports the endpoints it verified. Add fields compatibly within v1. A breaking change uses a new version.

The first integration target is one text round trip in an existing conversation. Nested discussions, attachments, Apple Pencil, automatic pairing, and incremental sync can follow once this path works. The fixture and client can be run without a Linux host.

When the bridge gains its first optional feature, add a capabilities response. A v1 client connected to a host without that response continues to offer the original text round trip. The iPad enables each new server-backed feature when the host advertises it. That lets the two repos release independently.

## Transport and authentication

Provide an HTTPS origin that the iPad can reach and whose certificate it trusts. Use a private network or tunnel between the devices. In this first slice, the user enters the origin and a ResOS-issued bearer token manually. The iPad keeps the token in memory for the session. ResOS issues a revocable token scoped to selected projects and permits read-only Codex runs through the bridge. Set the credential in the Authorization header. Keep OpenAI credentials and the raw Codex App Server on Linux.

Treat identifiers as opaque ASCII strings containing letters, digits, underscores, and hyphens. Return bodies as UTF-8 JSON. The shapes below are the public bridge shapes.

| Request                                                           | Success                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------- |
| GET /v1/projects                                                  | 200 with an array of objects containing `id` and `name`       |
| GET /v1/projects/{projectId}/conversations                        | 200 with an array of objects containing `id` and `title`      |
| GET /v1/projects/{projectId}/conversations/{conversationId}       | 200 with a conversation snapshot                              |
| POST /v1/projects/{projectId}/conversations/{conversationId}/runs | 202 with the accepted run, or 200 with the same run on replay |

A conversation snapshot contains `id`, `title`, `messages` in reading order, and `runs`. The [bridge fixture](BoardGPT/BridgeFixture.json) shows the exact JSON. Message `source` is the original UTF-8 text, including Markdown or LaTeX delimiters. Each message includes `id`, `revisionId`, and `role`, which is either `user` or `assistant`.

In the ResOS adapter, project IDs and names come from the project registry. Flatten the existing chat turns and saved replies into the message list. Use the existing question and answer revision identities so a later passage-selection request can refer back to the same source. Keep job IDs, request IDs, and statuses from the existing chat service.

POST accepts `{"requestId":"ios-generated-uuid","source":"Question text"}`. Accepting a request creates the user message and a durable run in ResOS. Use existing notebook and job storage. Bind the run to the selected project and apply ResOS's Codex Ask permissions. Preserve the source string.

The run has `id`, `requestId`, `status`, and an optional human-readable `error`. Status is one of `queued`, `running`, `complete`, `interrupted`, or `failed`. A complete run appears in the same snapshot as its saved assistant reply. The iPad periodically fetches the snapshot while it waits. This keeps the first contract independent of a streaming transport.

Deduplicate the request ID within the conversation, including after a restart. A repeated request with identical source returns the original run. The same ID with a changed source returns 409. Use 401 for invalid credentials, 404 for missing or inaccessible resources, and 400 for invalid input. An error body can contain a user-facing `error` string. Avoid exposing filesystem paths or secrets in bridge responses.

### Renaming chats

With `renameChat`, `POST /v1/projects/{projectId}/conversations/{conversationId}/rename` accepts `{"title":"Working notes"}` and returns `{id,title}`. The pairing must have access to the project and the conversation must belong to it. ResOS trims surrounding whitespace and rejects a blank title, line breaks, control characters, and titles over 120 UTF-16 code units. The persisted title survives the first message and is reflected in chat lists and discussion links.

## First integration check

1. Start the bridge against a disposable project and run the existing demo runtime. Confirm the iPad can read a conversation and post a text question.
2. Replay the same POST with the same request ID. Confirm the question and attempt appear once in ResOS, including after restart.
3. Switch to the host's ChatGPT-backed Codex runtime. Send a simple read-only question on the iPad and verify the same answer appears in the originating conversation on both devices.

## Optional Codex live controls

Clients discover `projectSkills`, `structuredRunActivity`, `runSteering`,
`queuedFollowUps`, and `pendingRunRequests` at `GET /v1/capabilities`. All
paths below are relative to `/v1/projects/{projectId}`, and require the
existing bearer token. The [live fixture](BoardGPT/BridgeLiveFixture.json) shows an opted-in snapshot.

| Request                                                      | Behavior                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /skills`                                                | Returns `{skills:[{id,name,description,enabled}]}`. Send only opaque IDs. ResOS resolves them against the current Linux catalog.                                                                                                                    |
| `POST /conversations/{chat}/runs`                            | Accepts optional `skillIds` (up to five) and `queueNext` (boolean). The latter captures the final context of earlier turns when the job starts. Existing project write submission applies the same options.                                         |
| `GET /conversations/{chat}?liveControls=1`                   | Adds `pendingRequests` and opts into structured run data, including queued jobs and accepted steering.                                                                                                                                              |
| `GET /conversations/{chat}/runs/{run}/events?liveControls=1` | Each SSE update includes the latest opted-in run and conversation `pendingRequests`. Reconnect with a fresh request to receive the current snapshot.                                                                                                |
| `POST /conversations/{chat}/runs/{run}/steer`                | Accepts `{requestId,expectedTurnId,source,skillIds?}`. Returns 200 with `{status:"accepted"}` or 409 with `{status:"ended"}`. A client keeps its draft on 409. An accepted request ID is replayable.                                                |
| `POST /conversations/{chat}/requests/{id}`                   | Submit `{answers:{questionId:"answer"}}` or `{answers:null}`. A permitted approval decline uses `{accept:false}`. Returns 200 with `{answered:true}`, 400 for invalid input, 403 for disallowed actions, or 409 for an expired or answered request. |

Run activity extends the existing `steps`, `summary`, and `usage` fields
with `items` (command or file-change records), `plan`, and `diff`. Entries
are plain text. Render text as data. `turnId` is the opaque steering
precondition. The optional `questionId` on snapshot runs identifies the
originating user message. Test `canSteer` before enabling the control. The optional
`steering` array lists acknowledged messages with their request IDs and
`queueNext` records the submitted follow-up intent. ResOS persists them.
Queues survive a client disconnect; a host restart applies the existing
interrupted-job recovery policy.

The pending request object contains `questions` and `approvals`. Each entry
carries its job and chat ID. `canAnswer` and `canDecline` are server
decisions. Remote changes to a running turn are allowed for Ask and for
project-write turns with a current project write grant. Desktop Agent runs
can have broader turn permissions and retain desktop control. Secret
questions are answered on desktop. Escalation approvals require a desktop
decision. A project write grant can decline a displayed approval but cannot
approve escalation. An enrolled client without opt-in receives the earlier
snapshot and SSE shape.

### Conversation activity and PDF revalidation

Conversation list entries may include `lastActivity` in Unix seconds. Authorized PDF reads emit a strong SHA-256 `ETag` and return 304 for an exact `If-None-Match` match after applying the usual read checks.
