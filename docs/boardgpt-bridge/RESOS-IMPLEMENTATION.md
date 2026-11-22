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
`BoardGPT/BridgeFixture.json`. Bridge runs use the normal notebook and job
storage and force Codex Ask mode. The default app-data notebook persists request
deduplication across restart.

Local verification uses `RESOS_RUNTIME=demo`, a temporary notebook and project,
and a loopback listener. Run it with:

```sh
npm run build
node --test tests/bridge.test.mjs
```
