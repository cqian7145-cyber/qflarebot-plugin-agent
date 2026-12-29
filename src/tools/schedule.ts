/**
 * 动态定时任务工具：支持一次性提醒、重复任务与 V2.0 结构化定时投递任务。
 *
 * V2.0 核心改进：
 * - 支持 5 字段 `cron` + IANA `timezone`（如 `"0 18 * * *"`, `"Asia/Shanghai"`）。
 * - 执行与交付解耦：结构化 `delivery`（`scene`, `target_id`, `format`, `retry_limit`）
 *   保存在任务定义中，到期由后端 Delivery Engine 自动投递，无需在 prompt 中反复写
 *   `owner.send_group_message`。
 * - 创建时从可信 `ToolExecutionContext` 持久化授权快照 `authority_json`；
 *   非已验证 Bot Owner（私聊）严禁创建跨会话投递任务。
 */
import type { RegisteredTool, ToolExecutionContext } from './types.js'
import { cancelSchedule, createSchedule, listSchedules } from '../store/d1.js'
import type { ReplyScene } from '../types.js'
import { isValidTimeZone } from './time.js'
import { nextCronRunAt, validateCronExpression } from '../automation/cron.js'
import { buildTaskAuthoritySnapshot } from '../automation/authority.js'
import { createStructuredTask } from '../automation/store.js'
import type { PrincipalRole, ResolvedPrincipal } from '../authorization/principal.js'
import type { TaskDeliveryFormat } from '../automation/types.js'

interface CreateInput {
  /** 可选任务名 */
  name?: string
  /** 相对现在的延迟，秒。与 at / cron 三选一 */
  delay_seconds?: number
  /** 绝对时间，ISO 8601 或 "YYYY-MM-DD HH:mm" */
  at?: string
  /** 5 字段 cron 表达式，例如 "0 18 * * *" */
  cron?: string
  /** IANA 时区，默认配置时区 */
  timezone?: string
  /** 到点时要执行的任务内容（仅描述研究/生成内容，不必写发送消息工具指令） */
  prompt: string
  /** 重复间隔，秒。不填就是一次性任务 */
  repeat_seconds?: number
  /** 可选结构化交付配置（仅已验证 Owner 私聊允许指定跨会话目标） */
  delivery?: {
    enabled?: boolean
    scene?: ReplyScene
    target_id?: string
    format?: TaskDeliveryFormat
    retry_limit?: number
  }
}

interface ListInput {
  limit?: number
}

interface CancelInput {
  id: string
}

const MAX_DELAY_SECONDS = 365 * 24 * 3600

/** 重复间隔的下限（秒）。与 inputSchema 的 `minimum: 60` 必须一致 */
const MIN_REPEAT_SECONDS = 60

function principalFromToolContext(context: ToolExecutionContext): ResolvedPrincipal {
  const role: PrincipalRole =
    context.principalRole ??
    (context.isVerifiedOwnerDirect
      ? 'BOT_OWNER'
      : context.actorRole === 'owner'
        ? 'GROUP_OWNER'
        : context.actorRole === 'admin'
          ? 'GROUP_ADMIN'
          : context.actorRole === 'member'
            ? 'GROUP_MEMBER'
            : context.scene === 'c2c' || context.scene === 'guild_dm'
              ? 'DIRECT_USER'
              : 'UNKNOWN')
  return {
    userId: context.actorId,
    scene: context.scene,
    targetId: context.targetId,
    role,
    isBotAdmin: role === 'BOT_OWNER' || role === 'BOT_ADMIN',
    isVerifiedOwner: role === 'BOT_OWNER',
    isDirectOwner: Boolean(context.isVerifiedOwnerDirect) || (role === 'BOT_OWNER' && context.scene === 'c2c'),
    legacyRole: context.actorRole ?? 'unknown',
  }
}

export function createScheduleTools(): RegisteredTool[] {
  return [createScheduleTool(), listSchedulesTool(), cancelScheduleTool()]
}

function createScheduleTool(): RegisteredTool {
  return {
    definition: {
      name: 'schedule.create',
      title: '创建定时任务',
      description:
        '创建一个定时任务。支持 delay_seconds、at 或 5 字段 cron 表达式 + timezone。' +
        'prompt 只需描述要研究/生成的内容；若配置了结构化 delivery，后端会在生成完成后自动按目标与格式投递，不需要在 prompt 中提及发送工具。' +
        '普通用户只能为当前会话创建任务；仅已验证 Owner 私聊允许指定跨群 target_id。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '任务名称（如「全球情报晚报」）', maxLength: 120 },
          delay_seconds: {
            type: 'integer',
            description: '从现在起多少秒后触发。例如「10 分钟后」传 600。与 at / cron 三选一',
            minimum: 60,
            maximum: MAX_DELAY_SECONDS,
          },
          at: {
            type: 'string',
            description:
              '绝对触发时间，ISO 8601（如 2026-10-29T09:00:00+08:00）或 "YYYY-MM-DD HH:mm"。与 delay_seconds / cron 三选一',
          },
          cron: {
            type: 'string',
            description: '标准 5 字段 cron 表达式（分 时 日 月 周），如 "0 18 * * *"。与 delay_seconds / at 三选一',
          },
          timezone: {
            type: 'string',
            description: 'IANA 时区，如 "Asia/Shanghai"。不填使用默认时区',
          },
          prompt: {
            type: 'string',
            description: '到点时要执行的内容。只描述内容本身，不必写调用发送消息工具的指令',
          },
          repeat_seconds: {
            type: 'integer',
            description: '重复间隔（秒）。不填就是一次性。例如每天早上 9 点传 86400',
            minimum: 60,
          },
          delivery: {
            type: 'object',
            description: '结构化交付配置。启用后由后端投递引擎自动发送，不依赖模型再次调用发送工具',
            properties: {
              enabled: { type: 'boolean' },
              scene: { type: 'string', enum: ['group', 'c2c', 'guild', 'guild_dm'] },
              target_id: { type: 'string', description: 'QQ group_openid 或用户 openid' },
              format: { type: 'string', enum: ['text', 'markdown'] },
              retry_limit: { type: 'integer', minimum: 1, maximum: 5 },
            },
          },
        },
        required: ['prompt'],
      },
      permission: { level: 3, scopes: ['schedule:write'] },
      sideEffect: 'workspace_write',
      timeoutMs: 5_000,
    },
    source: { type: 'builtin', id: 'schedule', name: '定时任务' },

    execute: async (context) => {
      const parsed = context.input as Partial<CreateInput>
      if (!parsed?.prompt?.trim()) {
        return fail('bad_request', '缺少 prompt')
      }

      const timezone = parsed.timezone?.trim() || context.timezone
      if (parsed.timezone && !isValidTimeZone(timezone)) {
        return fail('bad_request', `不支持的时区：${parsed.timezone}`)
      }

      const now = Date.now()
      let dueAt: number
      let cronExpr: string | undefined

      if (parsed.cron?.trim()) {
        const expr = parsed.cron.trim()
        const err = validateCronExpression(expr)
        if (err) return fail('bad_request', err)
        const next = nextCronRunAt(expr, now, timezone)
        if (next === null) return fail('bad_request', `Cron 表达式没有合法的未来触发时间：${expr}`)
        cronExpr = expr
        dueAt = next
      } else if (typeof parsed.delay_seconds === 'number') {
        if (parsed.delay_seconds < 60) return fail('bad_request', '延迟不能少于 60 秒')
        if (parsed.delay_seconds > MAX_DELAY_SECONDS) return fail('bad_request', '延迟不能超过一年')
        dueAt = now + parsed.delay_seconds * 1000
      } else if (parsed.at) {
        const parsedTime = parseAbsoluteTime(parsed.at, timezone)
        if (parsedTime === null) return fail('bad_request', `无法解析时间：${parsed.at}`)
        if (parsedTime <= now) return fail('bad_request', '指定的时间已经过去了')
        dueAt = parsedTime
      } else {
        return fail('bad_request', 'delay_seconds、at 与 cron 必须给一个')
      }

      let repeatSeconds: number | undefined
      if (!cronExpr && parsed.repeat_seconds !== undefined && parsed.repeat_seconds !== null) {
        const value = parsed.repeat_seconds
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return fail('bad_request', 'repeat_seconds 必须是数字')
        }
        if (!Number.isInteger(value)) {
          return fail('bad_request', 'repeat_seconds 必须是整数秒')
        }
        if (value < MIN_REPEAT_SECONDS) {
          return fail('bad_request', `重复间隔不能少于 ${MIN_REPEAT_SECONDS} 秒`)
        }
        if (value > MAX_DELAY_SECONDS) {
          return fail('bad_request', '重复间隔不能超过一年')
        }
        repeatSeconds = value
      }

      const principal = principalFromToolContext(context)
      const wantsDelivery = Boolean(parsed.delivery && (parsed.delivery.enabled !== false || parsed.delivery.target_id))

      // If caller supplies structured delivery or cron, persist full V2.0 task record with authority snapshot
      if (wantsDelivery || cronExpr) {
        const targetScene = (parsed.delivery?.scene ?? context.scene) as ReplyScene
        const targetId = (parsed.delivery?.target_id?.trim() || context.targetId)
        const targetScope = `${targetScene}:${targetId}`
        const isCrossChat = targetScope !== context.conversationId

        if (isCrossChat && !principal.isDirectOwner) {
          return {
            status: 'permission_denied',
            error: {
              code: 'cross_chat_denied',
              message: '只有经过后端验证的 Owner 私聊允许创建跨会话投递的定时任务。',
              retryable: false,
            },
          }
        }

        const authority = buildTaskAuthoritySnapshot(principal, targetScope, {
          allowProactiveDelivery: wantsDelivery && (principal.isDirectOwner || !isCrossChat),
        })

        const created = await createStructuredTask(context.db, {
          ...(parsed.name ? { name: parsed.name } : {}),
          conversation: context.conversationId,
          scene: context.scene as ReplyScene,
          targetId: context.targetId,
          prompt: parsed.prompt.trim(),
          dueAt,
          ...(cronExpr ? { cronExpr } : {}),
          ...(repeatSeconds !== undefined ? { repeatSeconds } : {}),
          timezone,
          authority,
          delivery: wantsDelivery
            ? {
                enabled: parsed.delivery?.enabled !== false,
                scene: targetScene,
                targetId,
                format: parsed.delivery?.format === 'text' ? 'text' : 'markdown',
                retryLimit: parsed.delivery?.retry_limit ?? 3,
              }
            : null,
          createdBy: context.actorId,
        })

        return {
          status: 'success',
          output: {
            id: created.id,
            name: created.name,
            cron: created.cronExpr,
            timezone: created.timezone,
            dueAt: new Date(created.dueAt).toISOString(),
            dueAtLocal: formatLocal(created.dueAt, created.timezone),
            repeatSeconds: created.repeatSeconds,
            delivery: created.delivery,
          },
        }
      }

      // Legacy simple reminder path (keeps exact parameter order expected by existing unit tests)
      const id = crypto.randomUUID()
      await createSchedule(context.db, {
        id,
        conversation: context.conversationId,
        scene: context.scene as ReplyScene,
        targetId: context.targetId,
        prompt: parsed.prompt.trim(),
        dueAt,
        ...(repeatSeconds !== undefined ? { repeatSeconds } : {}),
        createdBy: context.actorId,
      })

      return {
        status: 'success',
        output: {
          id,
          dueAt: new Date(dueAt).toISOString(),
          dueAtLocal: formatLocal(dueAt, context.timezone),
          repeatSeconds: repeatSeconds ?? null,
        },
      }
    },
  }
}

function listSchedulesTool(): RegisteredTool {
  return {
    definition: {
      name: 'schedule.list',
      title: '列出定时任务',
      description: '列出当前会话里所有还没触发的定时任务。',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } },
      },
      permission: { level: 1, scopes: [] },
      sideEffect: 'none',
      timeoutMs: 5_000,
      annotations: { readOnlyHint: true },
    },
    source: { type: 'builtin', id: 'schedule', name: '定时任务' },

    execute: async (context) => {
      const limit = (context.input as Partial<ListInput>)?.limit ?? 20
      const rows = await listSchedules(context.db, context.conversationId, limit)
      return {
        status: 'success',
        output: rows.map((row) => ({
          id: row.id,
          name: row.name ?? '',
          prompt: row.prompt,
          cron: row.cron_expr ?? null,
          dueAtLocal: formatLocal(row.due_at, row.timezone || context.timezone),
          repeatSeconds: row.repeat_seconds,
        })),
      }
    },
  }
}

function cancelScheduleTool(): RegisteredTool {
  return {
    definition: {
      name: 'schedule.cancel',
      title: '取消定时任务',
      description: '取消一个定时任务。先用 schedule.list 拿到 id。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'schedule.list 返回的 id' } },
        required: ['id'],
      },
      permission: { level: 3, scopes: ['schedule:write'] },
      sideEffect: 'workspace_write',
      timeoutMs: 5_000,
    },
    source: { type: 'builtin', id: 'schedule', name: '定时任务' },

    execute: async (context) => {
      const id = (context.input as Partial<CancelInput>)?.id
      if (!id) return fail('bad_request', '缺少 id')

      const cancelled = await cancelSchedule(context.db, id, context.conversationId)
      if (!cancelled) return fail('not_found', '没有找到这个任务，或者它已经不在活动状态')
      return { status: 'success', output: { id, cancelled: true } }
    },
  }
}

export function parseAbsoluteTime(input: string, timezone: string): number | null {
  const trimmed = input.trim()

  const withZone = Date.parse(trimmed)
  if (!Number.isNaN(withZone) && /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return withZone
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed)
  if (!match) {
    return Number.isNaN(withZone) ? null : withZone
  }

  const [, y, mo, d, h, mi, s] = match
  if (!isValidTimeZone(timezone)) {
    return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0))
  }

  return zonedTimeToEpoch(
    Number(y),
    Number(mo),
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? 0),
    timezone,
  )
}

export function zonedTimeToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timezone: string,
): number {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second)
  const offset = timezoneOffsetMs(utcGuess, timezone)
  return utcGuess - offset
}

function timezoneOffsetMs(epochMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const parts = formatter.formatToParts(new Date(epochMs))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second'),
  )
  return asUtc - epochMs
}

export function formatLocal(epochMs: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(epochMs))
  } catch {
    return new Date(epochMs).toISOString()
  }
}

function fail(code: string, message: string) {
  return { status: 'failed' as const, error: { code, message, retryable: false } }
}
