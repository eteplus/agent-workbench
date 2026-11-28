# Architecture Boundaries

## Layer Separation

- Keep `packages/workflow/src/domain/` 100% pure (enforced by `no-restricted-imports` in `vite.config.ts`, with the 5 legacy I/O modules `gates.ts`, `implementation-evidence.ts`, `paths.ts`, `tool-access-policy.ts`, and `workflow-state.ts` explicitly exempted there for future extraction).
- Keep interactive UI prompts (`confirm`, `select`, `input`, `editor`) in `packages/pi/` or thin host prompt adapters, never inside core domain rules.
- Keep `packages/workflow/src/base/` split cleanly by concern (`clock.ts`, `guards.ts`, `fs.ts`, `errors.ts`, `types.ts`, `crypto.ts`, `projection.ts`).

## Local Foolproofing Security Model

- Design guards to prevent model mistakes and hallucinations (writer lease, path scope resolved against `workingDirectory`, tree hash drift, approval binding, crash recovery), not adversarial tampering.
- Always resolve tool `write`/`edit` relative paths against the caller's `workingDirectory` (`context.cwd`) before checking repository and scope boundaries.

## State, Persistence & Notifications

- Treat SQLite (`state.db`) normalized tables as the single source of truth; keep `loadTask()` free of synchronous `git` subprocess calls.
- Persist deliverable notifications in `task_events` inside the same SQLite transaction and signal wakeups via `.notify`; serialize `task.json` exports inside the SQLite write lock so older revisions never overwrite newer ones.
- Drive task lifecycle strictly via explicit `transitionTaskStage` transitions; allow `awaiting_approval` to transition back to `active` on follow-up dispatches or revalidation, and return structured `BaselineEvaluation` objects instead of using `try/catch` for control flow.

## Process Check Execution

- Run fixed checks directly in a single detached process group streaming stdout/stderr to the log file with a bounded in-memory tail buffer; never terminate passing commands because of verbose output.
