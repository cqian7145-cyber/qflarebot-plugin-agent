import type { PluginDB } from '@qqbot/sdk'
import type { RegisteredTool, ToolExecutionContext } from './tools/types.js'
import { MAX_SYSTEM_PROMPT_CHARS, getActiveSystemPrompt, listSystemPromptVersions } from './admin-prompt-store.js'

export interface SystemPromptProposal {
  id: string
  content: string
  reason: string
  created_by: string
  created_at: number
  status: string
}

async function createProposal(
  db: PluginDB,
  input: { content: string; reason: string; actorId: string },
): Promise<SystemPromptProposal> {
  const content = input.content.trim()
  if (!content) throw new Error('新系统提示词不能为空')
  if (content.length > MAX_SYSTEM_PROMPT_CHARS) {
    throw new Error(`系统提示词超过 ${MAX_SYSTEM_PROMPT_CHARS} 字符上限`)
  }
  const proposal: SystemPromptProposal = {
    id: crypto.randomUUID(),
    content,
    reason: input.reason.trim().slice(0, 500),
    created_by: input.actorId,
    created_at: Date.now(),
    status: 'pending',
  }
  await db.run(
    `INSERT INTO {admin_prompt_proposals}
       (id, content, reason, created_by, created_at, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`,
    proposal.id,
    proposal.content,
    proposal.reason,
    proposal.created_by,
    proposal.created_at,
  )
  return proposal
}

export async function listSystemPromptProposals(db: PluginDB, limit = 10): Promise<SystemPromptProposal[]> {
  return db.all<SystemPromptProposal>(
    `SELECT id, content, reason, created_by, created_at, status
     FROM {admin_prompt_proposals}
     WHERE status IN ('pending', 'applying')
     ORDER BY created_at DESC LIMIT ?`,
    Math.max(1, Math.min(20, Math.trunc(limit))),
  )
}

export async function getSystemPromptProposal(db: PluginDB, id: string): Promise<SystemPromptProposal | null> {
  return db.first<SystemPromptProposal>(
    `SELECT id, content, reason, created_by, created_at, status
     FROM {admin_prompt_proposals} WHERE id = ? LIMIT 1`,
    id,
  )
}

export async function claimSystemPromptProposal(db: PluginDB, id: string, actorId: string): Promise<boolean> {
  const result = await db.run(
    `UPDATE {admin_prompt_proposals}
     SET status = 'applying'
     WHERE id = ? AND created_by = ? AND status IN ('pending', 'applying')`,
    id,
    actorId,
  )
  return result.changes > 0
}

export async function releaseSystemPromptProposal(db: PluginDB, id: string): Promise<void> {
  await db.run(
    `UPDATE {admin_prompt_proposals} SET status = 'pending' WHERE id = ? AND status = 'applying'`,
    id,
  )
}

export async function markSystemPromptProposalApplied(db: PluginDB, id: string): Promise<void> {
  await db.run(
    `UPDATE {admin_prompt_proposals} SET status = 'applied' WHERE id = ? AND status = 'applying'`,
    id,
  )
}

function ownerOnly(context: ToolExecutionContext, ownerId: string, botAdmins: readonly string[]): boolean {
  return context.scene === 'c2c' &&
    Boolean(ownerId) &&
    context.actorId === ownerId &&
    botAdmins.includes(context.actorId)
}

function denied(): { status: 'permission_denied'; error: { code: string; message: string; retryable: false } } {
  return {
    status: 'permission_denied',
    error: { code: 'owner_required', message: '该提示词工具仅允许经过后端验证的 Owner 私聊调用。', retryable: false },
  }
}

export function createOwnerPromptTools(
  ownerId: string,
  botAdmins: readonly string[],
  fallbackPrompt: string,
): RegisteredTool[] {
  const canUse = (context: ToolExecutionContext) => ownerOnly(context, ownerId, botAdmins)
  return [
    {
      source: { type: 'builtin', id: 'owner-prompt', name: 'Owner 系统提示词管理' },
      definition: {
        name: 'prompt.get',
        title: '读取当前系统提示词',
        description: '读取当前生效的基础系统提示词版本。仅 Owner 私聊可用。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
        permission: { level: 1, scopes: [] },
        sideEffect: 'none',
        timeoutMs: 5_000,
      },
      execute: async (context) => {
        if (!canUse(context)) return denied()
        const active = await getActiveSystemPrompt(context.db)
        return {
          status: 'success',
          output: active
            ? { version: active.version, content: active.content, createdAt: active.created_at }
            : { version: null, content: fallbackPrompt, source: 'plugin-config', message: '当前没有 D1 覆盖版本，以下是插件配置中的 system_prompt。' },
        }
      },
    },
    {
      source: { type: 'builtin', id: 'owner-prompt', name: 'Owner 系统提示词管理' },
      definition: {
        name: 'prompt.history',
        title: '查看系统提示词版本',
        description: '查看最近的系统提示词版本历史。仅 Owner 私聊可用。',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 20 } },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        permission: { level: 1, scopes: [] },
        sideEffect: 'none',
        timeoutMs: 5_000,
      },
      execute: async (context) => {
        if (!canUse(context)) return denied()
        const input = context.input as { limit?: number }
        const rows = await listSystemPromptVersions(context.db, input.limit ?? 10)
        return { status: 'success', output: rows.map((row) => ({
          version: row.version,
          createdBy: row.created_by,
          createdAt: row.created_at,
          chars: row.content.length,
        })) }
      },
    },
    {
      source: { type: 'builtin', id: 'owner-prompt', name: 'Owner 系统提示词管理' },
      definition: {
        name: 'prompt.propose_update',
        title: '提出系统提示词修改',
        description: '先调用 prompt.get 读取当前完整系统提示词，再结合 Owner 的明确要求生成一份完整的新提示词；保留原有有效功能、工具使用规范和安全边界，并保存为待确认提案。此工具不会直接激活新提示词；Owner 必须检查提案并通过 /admin prompt apply <proposal_id> --confirm 明确批准。',
        inputSchema: {
          type: 'object',
          required: ['content', 'reason'],
          additionalProperties: false,
          properties: {
            content: { type: 'string', minLength: 1, maxLength: MAX_SYSTEM_PROMPT_CHARS, description: '完整的新系统提示词，不是增量片段。必须保留已有有效功能约束。' },
            reason: { type: 'string', maxLength: 500, description: '简述修改目标、保留的行为与预期收益。' },
          },
        },
        annotations: { destructiveHint: false, idempotentHint: false },
        permission: { level: 3, scopes: ['workspace:write'] },
        sideEffect: 'workspace_write',
        timeoutMs: 8_000,
      },
      execute: async (context) => {
        if (!canUse(context)) return denied()
        const input = context.input as { content: string; reason: string }
        const proposal = await createProposal(context.db, {
          content: input.content,
          reason: input.reason,
          actorId: context.actorId,
        })
        return {
          status: 'success',
          output: {
            proposalId: proposal.id,
            status: proposal.status,
            chars: proposal.content.length,
            reason: proposal.reason,
            preview: proposal.content.slice(0, 1800),
            nextStep: `检查提案后，使用 /admin prompt apply ${proposal.id} --confirm 激活。未经确认不会改变线上提示词。`,
          },
        }
      },
    },
  ]
}
