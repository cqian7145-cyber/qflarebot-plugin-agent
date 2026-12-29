# Xiaoman Owner Authority & Control Plane V2.0

## Goal

Xiaoman Agent Harness V2.0 unifies all three administrative entrypoints behind one Control Plane (`src/control-plane/`), one Principal Resolver (`src/authorization/principal.ts`), one versioned `PromptService` (`src/control-plane/services/prompt.ts`), one mandatory durable audit ledger (`{control_audit}`), and a decoupled Automation Center & QQ Delivery Outbox (`src/automation/`, `src/delivery/`).

Core principle: **the model researches, understands, generates, and plans; backend code enforces authorization, state, scheduling, delivery, auditing, and recovery.**

## Identity, Principal Resolver & Security Separation

- `src/authorization/principal.ts` is the single source of truth for identity resolution across Web Dashboard routes, QQ `/admin` commands, Owner natural-language tools, and scheduled tasks.
- Security-sensitive fields (`owner_user_id`) come strictly from trusted host configuration (`ctx.config`) and **cannot** be overridden through runtime KV (`POST /api/settings` rejects them and `resolveConfig()` strips them if stale).
- Distinct RBAC roles separate `BOT_OWNER`, `BOT_ADMIN`, `GROUP_OWNER`, `GROUP_ADMIN`, `GROUP_MEMBER`, `DIRECT_USER`, `SCHEDULER`, and `UNKNOWN`.
  - Only backend-verified `BOT_OWNER` in QQ private chat (`scene === 'c2c'`) receives `message:send` and `control:manage`.
  - `GROUP_OWNER` and `GROUP_ADMIN` do not implicitly receive cross-chat `message:send`.
  - `SCHEDULER` never escalates to generic Owner privileges.
- Display names and preferred titles (`OwnerIdentity`) are purely contextual and never participate in authorization.

## Unified PromptService

Resolution precedence (transparently surfaced as `source`):

1. `d1` — active versioned prompt in `{admin_prompt_state}` / `{admin_prompt_versions}`
2. `kv` — legacy runtime KV override (`config:override.system_prompt`)
3. `plugin-config` — host plugin configuration (`ctx.config.system_prompt`)

All updates flow through `PromptService` with atomic `db.batch()` activation, optional `expectedVersion` optimistic locking, idempotency keys, version diff, and rollback. Saving `system_prompt` from the Dashboard now writes atomically to D1 instead of silently writing behind D1 into KV.

## Mandatory Control Plane Audit Ledger

`{control_audit}` records every privileged Control Plane mutation and access denial **regardless of `enable_audit`**. All payloads pass through `redactSensitiveData()` before storage so tokens, API keys, passwords, and Bearer headers never enter logs.

## Automation Center & Decoupled Delivery Engine

Scheduled tasks no longer depend on prompting the model to remember `owner.send_group_message`.

- Structured task fields in `{schedules}` store `name`, `cron_expr`, `timezone`, `model`, `allowed_tools_json`, `skills_json`, `timeout_ms`, `authority_json`, and `delivery_json`.
- At execution time, `verifyTaskAuthority()` re-evaluates the creator's **current** role and capabilities and intersects them with the creation snapshot. Revoked Owner/Admin proactive cross-chat tasks fail closed and pause automatically.
- Execution state and delivery state are separated in `{schedule_runs}` (`QUEUED`, `RUNNING`, `GENERATED`, `GENERATION_FAILED`, `DELIVERING`, `DELIVERED`, `DELIVERY_FAILED`, `DELIVERY_UNKNOWN`, `AUTH_DENIED`) with `UNIQUE(task_id, scheduled_at)` deduplication.
- Persistent `{delivery_outbox}` items use deterministic per-part idempotency keys (`${runId}:${scene}:${targetId}:${partIndex}`), store QQ API `message_id` receipts, retry confirmed failures without re-calling the LLM, and classify ambiguous network/timeout exceptions or expired leases as `UNKNOWN` (no blind auto-retry).

## Explicitly Out of Scope for Owner Natural-Language Tools

Even in verified Owner private chat, high-risk host actions remain excluded from natural-language tools: modifying `owner_user_id` or Bot Admin membership, credential/secret management, plugin uninstall, destructive bulk deletes, and platform security settings.
