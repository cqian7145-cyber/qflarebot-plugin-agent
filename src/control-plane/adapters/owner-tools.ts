/**
 * Owner Natural-Language Tools Adapter for Control Plane V2.0.
 *
 * Wraps unified Control Plane operations as RegisteredTool definitions for
 * verified Owner QQ private-chat runs ONLY (`scene === 'c2c'` + `isVerifiedOwner`).
 * Every call independently re-authenticates via `resolvePrincipal()` and goes
 * through `ControlPlaneDispatcher` (RBAC + mandatory audit ledger + idempotency).
 *
 * NOTE: `prompt.get`, `prompt.history`, `prompt.update`, `prompt.propose_update`,
 * and `owner.send_group_message` remain provided by `createOwnerPromptTools()`
 * so we never duplicate tool names.
 */
import type { PluginContext } from '@qqbot/sdk'
import type { AgentConfig } from '../../config/index.js'
import type { RegisteredTool, ToolExecutionContext, ToolResult } from '../../tools/types.js'
import { resolvePrincipal } from '../../authorization/principal.js'
import { getControlPlane } from '../index.js'
import type { ControlResult } from '../contracts.js'

function toToolResult(result: ControlResult<unknown>): ToolResult {
  if (result.ok) {
    return { status: 'success', output: result.data }
  }
  const code = result.error?.code ?? 'operation_failed'
  if (code === 'owner_required' || code === 'capability_denied' || code === 'entrypoint_denied' || code === 'admin_dm_required') {
    return {
      status: 'permission_denied',
      error: { code, message: result.error?.message ?? '权限拒绝', retryable: false },
    }
  }
  return {
    status: 'failed',
    error: {
      code,
      message: result.error?.message ?? '操作失败',
      retryable: Boolean(result.error?.retryable),
    },
  }
}

export function createOwnerControlPlaneTools(
  ctx: PluginContext<AgentConfig>,
): RegisteredTool[] {
  const plane = getControlPlane()

  const invoke = async (
    operation: string,
    toolCtx: ToolExecutionContext,
    input: Record<string, unknown>,
  ): Promise<ToolResult> => {
    const principal = resolvePrincipal(
      { scene: toolCtx.scene, userId: toolCtx.actorId, targetId: toolCtx.targetId },
      ctx.config,
      ctx.botAdmins ?? [],
    )
    const result = await plane.dispatch(
      operation,
      {
        ctx,
        principal,
        entrypoint: 'owner_tool',
        runId: toolCtx.runId,
        logger: toolCtx.logger,
      },
      input,
    )
    return toToolResult(result)
  }

  const wrap = (spec: {
    name: string
    title: string
    description: string
    inputSchema: Record<string, unknown>
    readOnly?: boolean
    sideEffect?: 'none' | 'workspace_write' | 'external_write'
  }): RegisteredTool => ({
    source: { type: 'builtin', id: 'control-plane', name: 'Owner 控制平面 V2' },
    definition: {
      name: spec.name,
      title: spec.title,
      description: `${spec.description}（仅经过后端验证的 Owner 私聊可用）`,
      inputSchema: spec.inputSchema,
      annotations: { readOnlyHint: Boolean(spec.readOnly) },
      permission: spec.readOnly
        ? { level: 4, scopes: ['control:manage'] }
        : { level: 4, scopes: ['control:manage'] },
      sideEffect: spec.sideEffect ?? (spec.readOnly ? 'none' : 'workspace_write'),
      timeoutMs: spec.name === 'mcp.test' || spec.name === 'model.test' || spec.name === 'task.trigger' ? 25_000 : 10_000,
    },
    execute: (toolCtx) => invoke(spec.name, toolCtx, (toolCtx.input ?? {}) as Record<string, unknown>),
  })

  return [
    wrap({
      name: 'prompt.rollback',
      title: '回滚系统提示词',
      description: '将生效系统提示词切换到指定历史版本。',
      inputSchema: {
        type: 'object',
        required: ['version'],
        properties: {
          version: { type: 'integer', minimum: 1 },
          expectedVersion: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'prompt.diff',
      title: '对比系统提示词差异',
      description: '对比两个系统提示词版本的行级差异。',
      readOnly: true,
      inputSchema: {
        type: 'object',
        properties: {
          fromVersion: { type: 'integer', minimum: 1 },
          toVersion: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'model.list',
      title: '列出可用模型',
      description: '列出 LLM 服务配置的全部模型别名及当前生效模型。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'model.switch',
      title: '切换默认模型',
      description: '将默认模型切换为指定的已配置模型别名。',
      inputSchema: {
        type: 'object',
        required: ['alias'],
        properties: { alias: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'model.test',
      title: '测试模型连通性',
      description: '测试指定或当前模型连通性与延迟。',
      readOnly: true,
      inputSchema: {
        type: 'object',
        properties: { alias: { type: 'string' } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'persona.list',
      title: '列出人格与绑定',
      description: '查看可用人格与各会话的人格绑定。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'persona.bind',
      title: '绑定会话人格',
      description: '为指定会话绑定或清除人格。',
      inputSchema: {
        type: 'object',
        required: ['conversation'],
        properties: {
          conversation: { type: 'string', minLength: 1 },
          persona: { type: 'string' },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'tool.list',
      title: '查看全局工具开关',
      description: '列出全局停用和显式启用的工具名单。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'tool.enable',
      title: '启用指定工具',
      description: '启用被停用的工具。',
      inputSchema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'tool.disable',
      title: '停用指定工具',
      description: '全局停用指定工具。',
      inputSchema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'mcp.list',
      title: '列出 MCP 服务',
      description: '查看所有远程 MCP 服务状态（脱敏，不含密钥）。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'mcp.test',
      title: '测试并同步 MCP 服务',
      description: '对指定 MCP 服务执行协议握手与工具刷新。',
      sideEffect: 'external_write',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'mcp.toggle',
      title: '启停 MCP 服务',
      description: '启用或停用指定的远程 MCP 服务。',
      inputSchema: {
        type: 'object',
        required: ['id', 'enabled'],
        properties: {
          id: { type: 'string', minLength: 1 },
          enabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'skill.list',
      title: '列出 Skills',
      description: '查看所有已注册 Skills 及启停状态。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'skill.toggle',
      title: '启停 Skill',
      description: '启用或停用指定的 Skill。',
      inputSchema: {
        type: 'object',
        required: ['id', 'enabled'],
        properties: {
          id: { type: 'string', minLength: 1 },
          enabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.list',
      title: '列出全局定时任务',
      description: '查看全局所有活动和已暂停的结构化定时任务（含投递目标、格式、最近成功与失败次数）。',
      readOnly: true,
      inputSchema: {
        type: 'object',
        properties: {
          includeCancelled: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.create',
      title: '创建结构化定时任务',
      description: '创建执行与交付解耦的定时任务。prompt 只写内容生成需求；delivery 指定 QQ 目标群/用户和格式，后端自动投递。',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          name: { type: 'string', maxLength: 120 },
          prompt: { type: 'string', minLength: 1 },
          cron: { type: 'string', description: '5 字段 cron 表达式，如 "0 18 * * *"' },
          timezone: { type: 'string', description: 'IANA 时区，如 "Asia/Shanghai"' },
          model: { type: 'string' },
          delivery: {
            type: 'object',
            required: ['scene', 'targetId'],
            properties: {
              enabled: { type: 'boolean' },
              scene: { type: 'string', enum: ['group', 'c2c', 'guild', 'guild_dm'] },
              targetId: { type: 'string', minLength: 1 },
              format: { type: 'string', enum: ['text', 'markdown'] },
              retryLimit: { type: 'integer', minimum: 1, maximum: 5 },
            },
          },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.update',
      title: '修改定时任务',
      description: '修改现有定时任务的时间、prompt、模型或交付目标。',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 1 },
          name: { type: 'string' },
          prompt: { type: 'string' },
          cron: { type: 'string' },
          timezone: { type: 'string' },
          model: { type: 'string' },
          enabled: { type: 'boolean' },
          delivery: {
            type: 'object',
            required: ['enabled', 'scene', 'targetId'],
            properties: {
              enabled: { type: 'boolean' },
              scene: { type: 'string', enum: ['group', 'c2c', 'guild', 'guild_dm'] },
              targetId: { type: 'string' },
              format: { type: 'string', enum: ['text', 'markdown'] },
              retryLimit: { type: 'integer', minimum: 1, maximum: 5 },
            },
          },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.pause',
      title: '暂停定时任务',
      description: '暂停指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.resume',
      title: '恢复定时任务',
      description: '重新启用已暂停的定时任务（后端会重新校验授权）。',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.cancel',
      title: '取消定时任务',
      description: '永久取消指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.runs',
      title: '查看定时任务运行历史',
      description: '查看指定定时任务的执行状态、生成结果及 QQ API 投递回执。',
      readOnly: true,
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.trigger',
      title: '立即执行定时任务',
      description: '手动立即触发一次指定定时任务并按其配置投递。',
      sideEffect: 'external_write',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'task.redeliver',
      title: '仅重投失败的定时任务',
      description: '不重新调用模型，重新投递已保存的内容。UNKNOWN 状态默认拒绝重发。',
      sideEffect: 'external_write',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', minLength: 1 },
          allowUnknown: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    }),
    wrap({
      name: 'runtime.status',
      title: '查看运行状态与健康度',
      description: '查看模型、提示词来源、开关、定时任务健康概览。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'runtime.metrics',
      title: '查看近期用量指标',
      description: '查看近 7 天对话、失败、工具调用与 Token 消耗。',
      readOnly: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }),
    wrap({
      name: 'audit.list',
      title: '查询控制平面审计日志',
      description: '查看高权限操作与拒绝访问的持久化审计记录。',
      readOnly: true,
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          operation: { type: 'string' },
          status: { type: 'string' },
        },
        additionalProperties: false,
      },
    }),
  ]
}
