# Passage Discussions over the ResOS Bridge

BoardGPT needs to create a side discussion from a message selection, return to its source, and reopen it from the parent chat. The same flow must work inside a side discussion. Reuse ResOS's notebook, revision, context, and discussion operations. The bridge's existing TLS, token, and project authorization rules apply.

## Optional capability

Authenticated GET /v1/capabilities returns `{"features":["discussions"]}`. An older bridge can return 404. The base chat operations continue to work. Advertise `discussions` once the host serves the routes and fields below.

## Conversation snapshots

Add optional `source` and `discussions` fields to a conversation snapshot. A side discussion's `source` holds its parent anchor. `discussions` lists direct children as objects with `id`, `title`, and `source`. Keep all existing fields and the existing project conversation listing compatible. Keep the stored context private to ResOS.

| Anchor field                 | Meaning                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `conversationId`             | The parent conversation's bridge ID                                               |
| `messageId` and `revisionId` | The parent message and immutable revision IDs used by the bridge                  |
| `startByte` and `endByte`    | Zero-based, end-exclusive UTF-8 byte offsets into that revision's original source |
| `quote`                      | The exact slice of saved source, including any Markdown or math delimiters        |

Expose the immutable revision using authenticated GET /v1/projects/{projectId}/conversations/{conversationId}/messages/{messageId}/revisions/{revisionId}. Return the existing bridge message shape with that revision's source. This lets the iPad show the original passage and highlight when the current message has changed. A missing or inaccessible parent, message, or revision returns 404. Preserve existing conversation snapshot behavior.

## Starting a discussion

POST /v1/projects/{projectId}/conversations/{conversationId}/discussions accepts `messageId`, `revisionId`, `startByte`, and `endByte`. The path identifies the parent. Resolve the saved revision server-side. Require a nonempty, non-whitespace slice on UTF-8 character boundaries. Convert wire byte offsets to ResOS's internal string offsets at the adapter. Use the canonical range and source quote with the existing discussion logic.

Return 201 with the new discussion's snapshot and 200 with an existing discussion's snapshot for an exact repeat. Reuse the first stored matching discussion in notebook order if older desktop sessions already created several discussions for the exact same anchor. Continue listing all existing discussion IDs in the snapshot. Perform the lookup and creation under one serialized notebook mutation so simultaneous retries cannot create duplicates. Opening or creating a discussion has no model call. The first prompt uses the existing runs route with the discussion's ID.

Use the existing 401 and 404 conventions. Return 400 for a malformed or invalid range. Keep parent and child lookups inside the token's authorized project.

## Shared example

For the message source `Let α satisfy \[x = 2\].`, byte offsets `[4, 24)` select `α satisfy \[x = 2\]`. Byte offset 5 lands inside `α` and must be rejected. A discussion based on this selection keeps the original revision and original quote even if the parent is later edited.

## Acceptance

1. An older client can still list and send messages, and a newer client connected to an older host can still use the original chat features.
2. The Unicode example round-trips, invalid split-byte ranges fail, and a revision from a different message or conversation fails.
3. Two concurrent creates against the same source return one discussion ID. The same anchor returns that ID after a restart.
4. A nested discussion stores the immediate parent, and a saved source remains retrievable after its message is edited.
5. The demo runtime responds inside a created discussion through the existing runs route. The reply appears in that discussion on both clients.
