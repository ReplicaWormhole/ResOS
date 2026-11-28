# ResOS repository guidance

## Purpose and status

ResOS is an Electron and TypeScript research IDE with project-scoped Codex
conversations. Read [the spec](docs/SPEC.md) and [the roadmap](docs/ROADMAP.md).
The legacy app is recorded in [the prototype reference](docs/LEGACY.md).

## Commands

- Install dependencies with `npm ci` using the Node version in `.nvmrc`.
- Run the desktop app with `npm start`.
- Run CI's source checks with `npm run check`.
- Format source with `npm run format`.
- Build the Linux package with `npm run package:linux`.
- Run the desktop checks as described in the [README](README.md).

## Feature documentation

- Before implementing any feature, update the [spec](docs/SPEC.md) with the
  intended behavior and acceptance checks. Update the [roadmap](docs/ROADMAP.md)
  or the applicable milestone plan, and revise other affected documentation,
  including the [README](README.md) when user-facing instructions change.
- After implementation, run the documented acceptance checks and compare the
  spec, plan, and affected documentation against the implemented behavior.
  Resolve discrepancies and record which checks passed or remain unverified
  before marking the feature complete.

## Coding and verification

- Work in one milestone at a time and name its requirement IDs. Update the
  owning documentation when behavior or supported platforms change.
- Keep workspace access, storage, and process control in main-process code
  behind the validated preload boundary. Keep the renderer sandboxed.
- Keep project IDs stable across schema changes. Preserve message revisions
  and source links when adding notebook features.
- Use temporary workspaces and app-data directories in automated tests. Use
  a fake runtime by default. A real Codex check is explicit and uses fixtures.
- Review diffs adversarially and record residual risks. Git ignores
  `node_modules/`, `dist/`, and `release/`. Keep credentials and project data
  outside the repository. Publishing requires a separate release decision.
