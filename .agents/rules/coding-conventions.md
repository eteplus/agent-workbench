# Coding Conventions

## No-Abbreviation Naming

- Prefer complete words in identifiers, fields, parameters, and SQL columns: `taskDirectory`, `repositoryRoot`, `dispatchOperation`, `implementationRunId`, `processGroupId`, `relativePath`, `workingDirectory`, `arguments`, `metadata`, `commitHash`, `treeHash`, `configuration`.
- Allow only universal technical acronyms: `id`, `json`, `git`, `ui`, `cli`, `url`, `iso`.
- Prefer plain, direct engineering names over obscure jargon (for example, `DispatchCoordinator` and `runDispatchFlow` instead of `DispatchSaga`).

## Domain Terminology Binding

- `Stage`: Persistent task lifecycle stage (`active`, `in_review`, `awaiting_approval`, `escalated`, `delivered`, `stopped`).
- `Step`: Dispatch execution step (`reserve`, `list`, `create_pane`, `start_agent`, `observe_session`, `verify_owner`, `send_prompt`).
- `Status`: Run or operation execution status (`running`, `done`, `partial`, `blocked`, `failed`, `cancelled`, `preparing`, `sending`, `uncertain`, `sent`, `aborted_no_prompt_sent`).
- `Verdict`: Review outcome (`pass`, `rework`, `fail`, `human`, `na`).
- `Check`: Configured project command run (`check_attempts`).
- `Baseline`: Verification baseline evaluation (`evaluateVerificationBaseline`).
- `Event`: Unified audit trail and main-session notification outbox (`task_events`).
- `allowedPaths`: Scoped repository relative paths (avoid `scope` / `scopes` drift in new APIs).

## Function Verb Contract

- `is*`: Pure boolean predicate with zero heavy I/O (`isValid*`).
- `get*`: In-memory lookup or cheap pure derivation.
- `read*`: Direct filesystem or Git inspection.
- `load*` / `save*`: Persistence aggregate read/write.
- `parse*`: Validate `unknown` input and return normalized typed data.
- `evaluate*`: Return a structured evaluation object without throwing business errors.
- `assert*`: Throw structured `WorkflowError` on violation and return `void` or `asserts`.
- `prompt*`: Interactive user confirmation/selection belonging strictly in host UI adapters.

## Types, Enums & Errors

- Use lowercase `snake_case` for string enum literals (or `kebab-case` for configuration literals).
- Distinguish `kind` and `type` by business meaning:
  - Use `kind` for entity, record, or value-object sub-classifications ("what sort of thing/variant is this?", e.g., `ApprovalRecord.kind`, `EvidenceFileState.kind`, `DecisionRecord.answerKind`).
  - Use `type` for events, messages, commands, or protocol payloads ("what event occurred / what message type is this?", e.g., `TaskStageEvent.type`, Pi session log `entry.type`, JSON Schema `type`).
- Model new variant records as discriminated unions rather than wide objects with all-optional fields.
- Keep existing persisted snapshot fields (`taskDir`, `repo`, `HistoryEvent.kind`) stable for backwards compatibility; apply naming and discriminated-union rules to new or refactored APIs.
- Throw `new WorkflowError(code, message, { details })` with lowercase `snake_case` error codes separated from human-readable messages.
- Write user-facing docs, error messages, and code comments in plain, direct Chinese that states concrete actors, actions, and next steps (avoid internet buzzwords, obscure jargon, and English calques).
- Cover default policy configurations (such as `requireUserApproval: true`, delivery modes, and workspace isolation) in tests for any approval or delivery flow.
