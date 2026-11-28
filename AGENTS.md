# Agent Workbench

Local multi-agent workflow workbench built on Node 24 native TypeScript, SQLite (`node:sqlite`), Pi Coding Agent (`packages/pi`), and Herdr (`packages/workflow`).

## Workspace Layout

- `packages/workflow`: Core workflow domain rules, normalized SQLite persistence, Git/Herdr adapters, services, and view builders.
- `packages/pi`: Pi extension registering `/workflow` commands, tools, lifecycle hooks, and notification sync.
- `packages/cli`: Thin CLI wrapper (`doctor`, `gate`, `cleanup`, `check`, `install-global`, `run-pi`).
- `core/` and `runtimes/`: Markdown specifications for workflow roles, permissions, acceptance, and Pi runtime contracts.
- `tests/`: Automated unit and integration tests (`vp test run`) plus documentation pointer checks.

## Rules & Conventions

- Read [.agents/rules/coding-conventions.md](.agents/rules/coding-conventions.md) before adding or renaming types, functions, enums, error codes, or files.
- Read [.agents/rules/architecture-boundaries.md](.agents/rules/architecture-boundaries.md) before modifying `domain/`, `store/`, `services/`, `packages/pi/`, or process/path guards.

## Verification

- Static check (format, lint, typecheck): `./node_modules/.bin/vp check`
- Test suite: `CI=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null ./node_modules/.bin/vp test run`
- Sandboxed `git` commands must also set `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null` so global `.gitconfig` access does not block.
- Local Git hooks under `.vite-hooks/` are installed automatically via `pnpm install` (`prepare: vp hooks enable`) or manually via `./node_modules/.bin/vp hooks enable` (`pre-commit` runs `vp staged`; `pre-push` runs `vp check` + `vp test run`).
