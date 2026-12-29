import type { PluginDB } from '@qqbot/sdk'
import type { RegisteredTool, ToolExecutionContext } from './tools/types.js'
import { MAX_SYSTEM_PROMPT_CHARS, createSystemPromptVersion, getActiveSystemPrompt, listSystemPromptVersions } from './admin-prompt-store.js'

import { recordControlAudit } from './control-plane/audit.js'
import { isVerifiedOwnerPrincipal } from './authorization/principal.js'

export interface SystemPromptProposal {
  id: string
  content: string
  reason: string
  created_by: string
  created_at: number
  status: string
}

export async function createSystemPromptProposal(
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
    isVerifiedOwnerPrincipal(
      { scene: context.scene, userId: context.actorId },
      { owner_user_id: ownerId },
      botAdmins,
    )
}

function denied(): { status: 'permission_denied'; error: { code: string; message: string; retryable: false } } {
  return {
    status: 'permission_denied',
    error: { code: 'owner_required', message: '该提示词工具仅允许经过后端验证的 Owner 私聊调用。', retryable: false },
  }
}

async function safeControlAudit(
  context: ToolExecutionContext,
  entry: Parameters<typeof recordControlAudit>[1],
): Promise<void> {
  if (!context.db || typeof context.db.run !== 'function') return
  await recordControlAudit(context.db, entry).catch((error: unknown) => {
    context.logger.warn('Owner 操作审计写入失败', { error: String(error), operation: entry.operation })
  })
}

export type OwnerGroupMessageSender = (groupId: string, message: string) => Promise<{ ok: boolean; messageId?: string; error?: string }>

export function createOwnerPromptTools(
  ownerId: string,
  botAdmins: readonly string[],
  fallbackPrompt: string,
  sendGroupMessage?: OwnerGroupMessageSender,
): RegisteredTool[] {
  const canUse = (context: ToolExecutionContext) => ownerOnly(context, ownerId, botAdmins)
  return [
    {
      source: { type: 'builtin', id: 'owner-authority', name: 'Owner 自然语言管理' },
      definition: {
        name: 'prompt.update',
        title: '直接更新系统提示词',
        description: '根据 Owner 明确提出的要求更新当前生效的完整系统提示词。先读取当前提示词并保留既有功能与安全约束，再写入新版本。仅经过后端验证的 Owner 私聊可用。',
        inputSchema: {
          type: 'object',
          required: ['content', 'reason'],
          properties: {
            content: { type: 'string', minLength: 1, maxLength: MAX_SYSTEM_PROMPT_CHARS },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
          additionalProperties: false,
        },
        annotations: { destructiveHint: false, idempotentHint: false },
        permission: { level: 4, scopes: ['workspace:write'] },
        sideEffect: 'workspace_write',
        timeoutMs: 8_000,
      },
      execute: async (context) => {
        if (!canUse(context)) return denied()
        const input = context.input as { content: string; reason: string }
        const current = await getActiveSystemPrompt(context.db)
        const saved = await createSystemPromptVersion(context.db, input.content, context.actorId, undefined, {
          reason: input.reason,
        })
        await safeControlAudit(context, {
          actorId: context.actorId,
          actorRole: 'BOT_OWNER',
          entrypoint: 'owner_tool',
          operation: 'prompt.update',
          targetType: 'prompt',
          targetId: `v${saved.version}`,
          before: { version: current?.version ?? null, chars: current?.content.length ?? fallbackPrompt.length },
          after: { version: saved.version, chars: saved.content.length, reason: input.reason.slice(0, 200) },
          status: 'success',
          runId: context.runId,
        })
        context.logger.info('Owner 通过自然语言更新系统提示词', {
          actorId: context.actorId,
          previousVersion: current?.version ?? null,
          version: saved.version,
          reason: input.reason.slice(0, 200),
        })
        return { status: 'success', output: {
          version: saved.version,
          previousVersion: current?.version ?? null,
          reason: input.reason,
          message: '系统提示词已更新，新版本将在后续 Agent run 生效。',
        } }
      },
    },
    {
      source: { type: 'builtin', id: 'owner-authority', name: 'Owner 自然语言管理' },
      definition: {
        name: 'owner.send_group_message',
        title: '代表 Owner 主动发送 QQ 群消息',
        description: '仅在当前 QQ 私聊发起者通过 Owner OpenID 与 Bot Admin 双重验证时可用。代表 Owner 向指定 QQ 群主动发送一条纯文本消息。group_id 必须是 QQ 平台提供的 group_openid，不得猜测或从群名推断；message 是完整发送内容。注意：定时任务不要把本工具写进 prompt，应使用 task.create / schedule.create 的结构化 delivery 字段由后端自动交付。',
        inputSchema: {
          type: 'object',
          required: ['group_id', 'message'],
          properties: {
            group_id: { type: 'string', minLength: 1, maxLength: 256 },
            message: { type: 'string', minLength: 1, maxLength: 4000 },
          },
          additionalProperties: false,
        },
        annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
        behavior: { preventsFinalResponse: false },
        permission: { level: 4, scopes: ['message:send'] },
        sideEffect: 'external_write',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        if (!canUse(context)) return denied()
        if (!sendGroupMessage) return {
          status: 'failed',
          error: { code: 'group_send_unavailable', message: '宿主主动群消息发送接口不可用。', retryable: false },
        }
        const input = context.input as { group_id: string; message: string }
        const groupId = input.group_id.trim()
        const message = input.message.trim()
        if (!groupId || !message) return {
          status: 'failed',
          error: { code: 'invalid_input', message: '群 ID 和消息内容不能为空。', retryable: false },
        }
        const result = await sendGroupMessage(groupId, message)
        if (!result.ok) {
          await safeControlAudit(context, {
            actorId: context.actorId,
            actorRole: 'BOT_OWNER',
            entrypoint: 'owner_tool',
            operation: 'owner.send_group_message',
            targetType: 'qq_group',
            targetId: groupId,
            after: { chars: message.length },
            status: 'failed',
            errorCode: 'qq_send_failed',
            errorMessage: result.error ?? 'QQ 群消息发送失败。',
            runId: context.runId,
          })
          return {
            status: 'failed',
            error: { code: 'qq_send_failed', message: result.error ?? 'QQ 群消息发送失败。', retryable: true },
          }
        }
        await safeControlAudit(context, {
          actorId: context.actorId,
          actorRole: 'BOT_OWNER',
          entrypoint: 'owner_tool',
          operation: 'owner.send_group_message',
          targetType: 'qq_group',
          targetId: groupId,
          after: { messageId: result.messageId ?? null, chars: message.length },
          status: 'success',
          runId: context.runId,
        })
        context.logger.info('Owner 授权 Agent 主动发送群消息', {
          actorId: context.actorId,
          groupId,
          messageId: result.messageId ?? null,
          chars: message.length,
        })
        return { status: 'success', output: {
          groupId,
          messageId: result.messageId ?? null,
          message: 'QQ 群消息已发送。',
        } }
      },
    },
    {
      source: { type: 'builtin', id: 'owner-prompt', name: 'Owner 系统提示词管理' },
      definition: {
        name: 'prompt.get',
        title: '读取当前系统提示词',
        description: '读取当前生效的基础系统提示词版本与配置来源（d1 / kv / plugin-config）。仅 Owner 私聊可用。',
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
            ? { version: active.version, content: active.content, source: 'd1', createdAt: active.created_at, reason: active.reason ?? '' }
            : { version: null, content: fallbackPrompt, source: 'plugin-config', message: '当前没有 D1 覆盖版本，以下是当前生效的基础 system_prompt。' },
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
          reason: row.reason ?? '',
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
        const proposal = await createSystemPromptProposal(context.db, {
          content: input.content,
          reason: input.reason,
          actorId: context.actorId,
        })
        await safeControlAudit(context, {
          actorId: context.actorId,
          actorRole: 'BOT_OWNER',
          entrypoint: 'owner_tool',
          operation: 'prompt.propose_update',
          targetType: 'prompt_proposal',
          targetId: proposal.id,
          after: { chars: proposal.content.length, reason: proposal.reason },
          status: 'success',
          runId: context.runId,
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
