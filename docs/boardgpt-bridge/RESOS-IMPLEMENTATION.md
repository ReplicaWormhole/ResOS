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
Ask mode. The default app-data notebook persists request and discussion
deduplication across restart.

When `/v1/capabilities` includes `images`, a run request may include one
`imageJPEG` string containing base64 for a JPEG up to 2 MiB. ResOS stores the
sent bytes in `chat-images/`, records `imageId` on the originating message, and
passes the saved JPEG to Codex as a local image. The authenticated message
route `GET /v1/projects/{projectId}/conversations/{conversationId}/messages/{messageId}/image`
returns the image. Desktop readers can open it from the question in ResOS.

Local verification uses `RESOS_RUNTIME=demo`, a temporary notebook and project,
and a loopback listener. Run it with:

```sh
npm run build
node --test tests/bridge.test.mjs
```
