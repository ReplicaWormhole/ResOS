# ResOS Bridge v1 implementation

The desktop app can start the Bridge v1 HTTP listener when `RESOS_BRIDGE_PORT`
is set to a port from 1 through 65535. It listens on `127.0.0.1` by default;
set `RESOS_BRIDGE_HOST` when a trusted tunnel requires a different bind address.
Put the listener behind an HTTPS tunnel or reverse proxy before connecting an
iPad. The bridge itself does not terminate TLS.

On first start, ResOS creates a 256-bit bearer token in its app data directory
as `bridge-token` with owner-only permissions. Enter that token in the iPad
client. It is scoped to the projects currently registered in ResOS. Removing
the token file and restarting ResOS rotates the token. The token is never
returned by the HTTP API. The bridge is disabled when `RESOS_BRIDGE_PORT` is
unset.

The routes and JSON bodies follow `RESOS-BRIDGE.md` and
`BoardGPT/BridgeFixture.json`. The optional `GET /v1/capabilities` response
advertises `discussions`. Discussion anchors expose UTF-8 byte offsets while
ResOS stores its existing string offsets; the adapter translates between them.
Revision lookup serves saved immutable message revisions, and discussion
creation reuses the notebook's serialized mutation for create-or-return-existing
behavior. Bridge runs use the normal notebook and job storage and force Codex
Ask mode. Codex Ask runs can use the built-in live web search tool for
public sources. Ask still uses a read-only command sandbox with command
network access and escalation disabled. The default app-data notebook
persists request and discussion
deduplication across restart.

When `renameChat` is advertised, a pairing can rename a chat within an
accessible project. ResOS validates the title and persists it with the
conversation atomically so the first message preserves the explicit title.

`GET /v1/recent-answers` returns up to 50 dated, completed replies, newest
first, from projects allowed by the current pairing. It returns preview text
and IDs for opening the original reply. The route reads stored notebook data
with no runtime invocation. Older bridges return 404.

When `/v1/capabilities` includes `images`, a run request may include one
`imageJPEG` string containing base64 for a JPEG up to 2 MiB. ResOS stores the
sent bytes in `chat-images/`, records `imageId` on the originating message, and
passes the saved JPEG to Codex as a local image. The authenticated message
route `GET /v1/projects/{projectId}/conversations/{conversationId}/messages/{messageId}/image`
returns the image. Desktop readers can open it from the question in ResOS.

For PROJ-01 and CHAT-01, the bridge advertises `createChat` for scoped creation
of empty top-level chats. The client supplies a UUID and can retry safely. Set
`RESOS_BRIDGE_REPO_ROOT` to an absolute directory to allow the paired owner
token to register Git repositories within that directory. This opts the token
into expanding the project list. Repository paths are canonicalized and
restricted to that directory. Project registration leaves files in place and
returns the existing project for an already registered repository.

For project-scoped Codex edits, set `RESOS_BRIDGE_WRITE_ROOTS` to a
colon-separated list of approved directories. As configured by the desktop
service, the owner pairing can request write runs for registered projects
under those roots. Ask stays the default. Agent runs can use live web search
and shell networking. Shell writes stay inside the project, and permission
escalation is disabled. The iPad can stop its write run from the originating
conversation.

The folder picker lists folders inside the configured
`RESOS_BRIDGE_REPO_ROOT` and can link ordinary folders. To allow creating
folders from the picker, include that shared root in
`RESOS_BRIDGE_WRITE_ROOTS`. Within registered projects under those roots,
the file browser can create new directories and empty files. Creation is
exclusive and uses the same no-symlink workspace traversal as file reads.

BoardGPT's PDF workspace (IDE-02 and CHAT-01) uses the optional
`projectPDFs` capability and the authenticated, read-only
`GET /v1/projects/{id}/workspace-pdf?path=...` endpoint. It serves regular
PDF files up to 32 MiB using the same project and path checks as text
previews. Pencil markup is stored on the iPad; only an explicitly sent page
image is included in the notebook prompt.

Local verification uses `RESOS_RUNTIME=demo`, a temporary notebook and project,
and a loopback listener. Run it with:

```sh
npm run build
node --test tests/bridge.test.mjs
```

### Document downloads and saves

`workspaceDownload` enables project-scoped downloads at
`GET /v1/projects/{projectId}/workspace-download?path=…`. ResOS returns up to
32 MiB of original bytes as `application/octet-stream` with no-store caching.
Hidden paths, symlinks, directories, and files over the limit are rejected.

Text reads return a SHA-256 revision alongside the UTF-8 text. Projects
advertising `workspaceEdit` accept `POST` at `workspace-file?path=…` with
`{revision,text}`. A successful response carries the new revision. A stale
revision returns 409. ResOS serializes saves targeting the same path in its
process and rechecks the file before atomic replacement.

Projects advertising `workspaceSavePDF` accept an `application/pdf` body at
`POST .../workspace-pdf?path=…`. The destination is a visible project-relative
PDF path with an existing parent, and the limit is 32 MiB. ResOS publishes
the completed file atomically, returns 201 with the file entry, and returns
409 on a name collision. Both write routes require the existing scoped
project write grant.

### Optional live Codex controls

For BRIDGE-02, the [wire contract](RESOS-BRIDGE.md#optional-codex-live-controls)
and [live fixture](BoardGPT/BridgeLiveFixture.json) describe the capabilities
offered by the Linux host. Capable clients opt into structured snapshots and
SSE events with `liveControls=1`. Jobs, follow-ups, and acknowledged steering
use the existing notebook. Pending approvals and questions belong to the
active runtime and clear when the request resolves or the turn ends.

The host keeps permission decisions. The project write grant permits
steering an already scoped project-write run. Desktop Agent runs with
potential escalation retain desktop steering and question control. A
paired client with a project write grant can decline a pending approval.
Approving escalation and answering secret questions stay on desktop.

### Chat activity and PDF revalidation

Conversation lists expose optional `lastActivity` timestamps in Unix seconds
from saved run submission, start, and completion times. BoardGPT applies
discussion activity to its ancestor chats.

PDF responses carry a strong SHA-256 `ETag`. An exact `If-None-Match` match
returns 304 after authenticating and reading the contained PDF. Older clients
continue to receive the file bytes.
