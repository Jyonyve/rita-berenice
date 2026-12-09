# Agentic Coding Guide

This project uses agentic coding as a layered workflow:

1. `AGENTS.md` gives always-on repository rules.
2. `.agents/skills/*` gives task-specific workflows.
3. Package scripts and CI provide enforceable verification gates.
4. Optional Codex automation can be added later for PR review or scheduled checks.

## Daily Workflow

Start each task by identifying the owner package:

- Client UI and browser behavior: `packages/client`.
- Server routes, RAG, LLM orchestration, and persistence: `packages/server`.
- Shared contracts, constants, and helpers: `packages/shared`.

Use the repo-local skills when relevant:

- `rag-change`: RAG, LLM, prompt, schema, vector retrieval, memory, or model behavior.
- `tooling-upgrade`: package scripts, CI, Docker, TypeScript, formatting, pnpm, Turbo, or dependencies.

Run the narrowest useful gate first:

```bash
pnpm format:check
pnpm typecheck
pnpm build:server
pnpm build:client
pnpm build:static
pnpm check
```

Use `pnpm check` before handing off broad changes.

## Public App Verification

Use Node 24 and the pnpm version pinned in `package.json`. Run the frozen install, production and full dependency audits, `pnpm check`, `pnpm lint`, and `pnpm build:static` against the same lockfile. The manual Pages and demo deployments use the public static and Docker builds.

| Area                | What to verify                                                                                                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat and access     | Session initialization persists its starting state atomically. Generated replies and finalized turns update the session preview in the same transaction. Finalization and resumed work check current character visibility.          |
| Document operations | Owner-scoped request IDs and durable status support retries and recovery. Batch diagnostics record status and completeness metadata. Use synthetic fixtures and mocked providers for recovery tests.                                |
| Public browser      | Open a missing route under `/rita-berenice/`, follow the recovery link, and check the logo and manifest URLs against that prefix. The server build also serves the app at `/`.                                                      |
| PostgreSQL          | Apply `pnpm db:migrate:run` to both an empty pgvector database and a disposable database at the previous public schema with synthetic rows. The PostgreSQL CI job runs the owner-scoped persistence suites against a fresh fixture. |

The active migration directory is `packages/server/db/bootstrap`. Add migrations and Drizzle snapshots with `pnpm db:generate`. Keep applied migration files intact. The `compose.yaml` database and authentication service bind to loopback for local verification.

## What Agents Should Avoid

- Do not read or print `.env` files.
- Do not change stored data shapes without a migration plan.
- Do not add broad dependency upgrades while doing unrelated work.
- Do not commit generated logs, build output, caches, or local runtime data.

## Future Automation

The next safe automation layer is a Codex PR review workflow that uses a prompt from `.github/codex/prompts/review.md`.

Before enabling that workflow:

1. Add an `OPENAI_API_KEY` repository secret.
2. Limit the workflow to trusted actors or require manual approval.
3. Keep the Codex run read-only for review-only tasks.
4. Keep deployment workflows separate from agent review workflows.
