> **Language:** **English** | [简体中文](AGENTS.zh-CN.md)

# Project Development Rules

This file applies to this repository and all of its subdirectories. For phase scope, parallel task splits, and acceptance criteria, see the [v1 Development Specification](docs/en/v1-spec.md).

## System Naming

- The commerce system is uniformly named **HL**. The storefront, admin console, project documentation, demo materials, and repository-owned configuration must all use **HL** and must not reintroduce any legacy brand name. Upstream third-party dependency package names and runtime entrypoints follow their upstream interfaces. See the [HL Branding Note](docs/en/development-progress.md#hl-branding).

## Phase Startup & Parallel Execution

- Before starting work in a new session, read the v1 Development Specification and [Development Progress](docs/en/development-progress.md) to verify the current stage, relevant files, latest acceptance results, and pending items. Resume the current stage or pick up from the next step recorded in the last completed stage.
- Proceed according to Section 6 of the specification. **Stages 2, 3, and 4 advance based on local acceptance and written handoff.** Once local required checks for the current stage pass, record the actual evidence, pending external checks, and recovery conditions in `docs/en/development-progress.md` (and `开发进度.md`) before moving to the next stage. Live handset acceptance for Meta and Evolution may be batched later.
- Stage 5 may complete local regressions, reproducible verification checks, delivery docs, and simulated demos first while logging pending external checks. When live handset or container cold-start evidence is still missing, record those items as pending. Mark v1 as finally accepted only after all P0 required items pass; start P1 only after all P0 checks pass.
- Dispatch independent parallel subtasks according to the specification. All sub-agents use **GPT-6.1 Terra, High reasoning** (`model=gpt-6.1-terra`, `reasoning_effort=high`). Establish shared contracts and file ownership before making parallel edits. If the designated configuration is unavailable, the primary agent takes over the subtask and logs the reason and actual division of work in the progress log.
- The primary agent owns shared contracts, integration, and final acceptance. Parallel subtasks hand back changed files, reproducible verification results, and open issues, which the primary agent consolidates into the stage record.

## Per-Stage Acceptance & Written Handoff

Applies to Stages 1 through 5. At the end of each stage, the primary agent updates the progress log before closing the stage or switching sessions, using concise entries covering four items:

1. **Completed items**: Features actually delivered, key modified files, and commit hashes when committed.
2. **Acceptance evidence**: Exact commands or operations executed, observed outcomes, and evidence locations. Specify verified channels for live handset tests. Redact logs, order numbers, and screenshots as needed.
3. **Pending items**: Checks not yet passing, not yet executed, or blocked on external dependencies, along with reasons. Write "None" if nothing remains pending.
4. **Next step**: The first concrete action for the next session and its stage. Stage 5 records delivery status and follow-up scope.

Sessions touching v1 P0 must read the [Unified Acceptance Ledger](docs/en/v1-p0-acceptance-ledger.md) before starting. After any acceptance-affecting code change, environment change, or re-verification, update the relevant entries and append the session's outcome and redacted evidence links. Current pass/pending status follows the ledger, while detailed evidence remains in the stage acceptance records.

Record status accurately as either "Local acceptance passed" or "Final acceptance passed". If a local required check fails, log the defect and recovery criteria and resolve the local blocker first. When only external checks remain pending, follow the rules above to advance while retaining the pending items, recovery conditions, and follow-up steps.
