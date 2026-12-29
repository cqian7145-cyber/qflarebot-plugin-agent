/**
 * 配置、人格与连通性测试（已接入 Control Plane V2.0 PromptService 与强制审计）
 *
 * - `system_prompt` 通过统一 `PromptService` 原子写入 D1 版本库，避免与 KV 双源冲突；
 * - 安全敏感字段（`owner_user_id`）禁止通过本接口写入 KV 覆盖；
 * - 每次配置 / 人格变更均强制写入 `{control_audit}`（自动脱敏）。
 */
import type { Route } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import type { LLMService } from '../llm/contract.js'
import { setPersonaBinding } from '../persona.js'
import {
  clearConfigOverride,
  patchConfigOverride,
  type ConfigOverride,
} from '../runtime-config.js'
import { resolveConfig } from '../effective-config.js'
import { isSecuritySensitiveConfigKey, resolvePrincipal } from '../authorization/principal.js'
import { recordControlAudit } from '../control-plane/audit.js'
import { PromptService } from '../control-plane/services/prompt.js'
import { validateConfigField } from './config-validation.js'

async function safeAudit(
  ctx: Parameters<Route<AgentConfig>['handler']>[0]['ctx'],
  entry: Parameters<typeof recordControlAudit>[1],
): Promise<void> {
  if (!ctx.db || typeof ctx.db.run !== 'function') return
  await recordControlAudit(ctx.db, entry).catch(() => undefined)
}

export function createSettingsRoutes(): Route<AgentConfig>[] {
  return [
    {
      method: 'POST',
      path: '/api/settings',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        let body: { patch?: unknown; reset?: unknown; expectedPromptVersion?: unknown }
        try {
          body = (await request.json()) as { patch?: unknown; reset?: unknown; expectedPromptVersion?: unknown }
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }

        const principal = resolvePrincipal(
          { scene: 'admin', userId: 'admin', isAdminPanel: true },
          ctx.config,
          ctx.botAdmins ?? [],
        )

        // 全量重置
        if (body.reset === true) {
          await clearConfigOverride(ctx.kv)
          await safeAudit(ctx, {
            actorId: principal.userId,
            actorRole: principal.role,
            entrypoint: 'dashboard',
            operation: 'settings.reset_all',
            targetType: 'config',
            targetId: 'override',
            status: 'success',
          })
          return Response.json({ ok: true, reset: true })
        }

        const config = await resolveConfig(ctx)
        const patch: ConfigOverride = {}
        let systemPromptUpdate: string | null | undefined

        if (body.patch !== undefined) {
          if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
            return Response.json({ ok: false, error: 'patch 必须是对象' }, { status: 400 })
          }
          for (const [key, value] of Object.entries(body.patch as Record<string, unknown>)) {
            if (isSecuritySensitiveConfigKey(key)) {
              await safeAudit(ctx, {
                actorId: principal.userId,
                actorRole: principal.role,
                entrypoint: 'dashboard',
                operation: 'settings.update',
                targetType: 'config',
                targetId: key,
                status: 'denied',
                errorCode: 'security_sensitive_field',
                errorMessage: '禁止通过运行期 KV 覆盖安全敏感字段',
              })
              return Response.json(
                { ok: false, error: `${key} 属于安全敏感配置，禁止通过运行期 KV 覆盖修改；请在宿主插件配置表单中修改。` },
                { status: 400 },
              )
            }
            if (value === null) {
              if (!(key in config) && key !== 'personas') {
                return Response.json({ ok: false, error: `未知配置项：${key}` }, { status: 400 })
              }
              if (key === 'system_prompt') {
                systemPromptUpdate = null
              }
              patch[key as keyof AgentConfig] = undefined
              continue
            }
            const invalid = validateConfigField(key, value, ctx, config)
            if (invalid) return Response.json({ ok: false, error: invalid }, { status: 400 })
            if (key === 'system_prompt' && typeof value === 'string') {
              systemPromptUpdate = value
              continue
            }
            patch[key as keyof AgentConfig] = value as never
          }
        }

        // 指定字段重置
        if (Array.isArray(body.reset)) {
          for (const key of body.reset) {
            if (typeof key !== 'string' || isSecuritySensitiveConfigKey(key)) continue
            if (key === 'system_prompt') systemPromptUpdate = null
            patch[key as keyof AgentConfig] = undefined
          }
        }

        // 若包含 system_prompt，统一走 PromptService 写入 D1 版本库（避免 D1 遮蔽 KV）
        let promptResult: { version: number | null; source: string } | undefined
        if (systemPromptUpdate !== undefined && ctx.db && typeof ctx.db.run === 'function') {
          const promptSvc = new PromptService(ctx)
          if (systemPromptUpdate === null) {
            await promptSvc.reset().catch(() => undefined)
            const nextPrompt = await promptSvc.getEffective()
            promptResult = { version: nextPrompt.version, source: nextPrompt.source }
          } else if (systemPromptUpdate.trim()) {
            const expectedVersion =
              body.expectedPromptVersion === null
                ? null
                : typeof body.expectedPromptVersion === 'number'
                  ? body.expectedPromptVersion
                  : undefined
            try {
              const { saved } = await promptSvc.update({
                content: systemPromptUpdate,
                actorId: principal.userId,
                reason: '通过控制面板保存系统提示词',
                ...(expectedVersion !== undefined ? { expectedVersion } : {}),
              })
              promptResult = { version: saved.version, source: 'd1' }
              // 同步清理旧 KV system_prompt 覆盖，消除双源漂移
              patch.system_prompt = undefined
            } catch (error) {
              const code = (error as { code?: string })?.code
              return Response.json(
                {
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                  ...(code ? { code } : {}),
                },
                { status: code === 'version_conflict' ? 409 : 400 },
              )
            }
          } else {
            // 空字符串表示清空覆盖回退默认
            await promptSvc.reset().catch(() => undefined)
            patch.system_prompt = ''
          }
        } else if (typeof systemPromptUpdate === 'string') {
          patch.system_prompt = systemPromptUpdate
        }

        const next = await patchConfigOverride(ctx.kv, patch, ctx.config)
        await safeAudit(ctx, {
          actorId: principal.userId,
          actorRole: principal.role,
          entrypoint: 'dashboard',
          operation: 'settings.update',
          targetType: 'config',
          targetId: Object.keys({ ...patch, ...(systemPromptUpdate !== undefined ? { system_prompt: true } : {}) }).join(','),
          after: {
            keys: Object.keys(patch),
            ...(promptResult ? { prompt: promptResult } : {}),
          },
          status: 'success',
        })
        return Response.json({
          ok: true,
          overriddenKeys: Object.keys(next),
          ...(promptResult ? { prompt: promptResult } : {}),
        })
      },
    },

    {
      method: 'POST',
      path: '/api/persona',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        let body: { conversation?: unknown; persona?: unknown }
        try {
          body = (await request.json()) as { conversation?: unknown; persona?: unknown }
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }
        const conversation = typeof body.conversation === 'string' ? body.conversation.trim() : ''
        if (!conversation) return Response.json({ ok: false, error: '缺少 conversation' }, { status: 400 })

        const persona = typeof body.persona === 'string' ? body.persona.trim() : ''
        if (persona) {
          const config = await resolveConfig(ctx)
          const known = (config.personas ?? []).some((item) => item.name.trim() === persona)
          if (!known) return Response.json({ ok: false, error: `没有名为 ${persona} 的人格` }, { status: 400 })
        }

        await setPersonaBinding(ctx.db, conversation, persona || undefined)
        await safeAudit(ctx, {
          actorId: 'admin',
          actorRole: 'BOT_ADMIN',
          entrypoint: 'dashboard',
          operation: 'persona.bind',
          targetType: 'persona_binding',
          targetId: conversation,
          after: { conversation, persona: persona || null },
          status: 'success',
        })
        return Response.json({ ok: true, conversation, persona: persona || null })
      },
    },

    {
      method: 'POST',
      path: '/api/test',
      auth: 'admin',
      handler: async ({ ctx }) => {
        try {
          const llm = ctx.service<LLMService>('llm')
          const config = await resolveConfig(ctx)
          const result = await llm.ping({ alias: config.model })
          return Response.json({
            ok: result.ok,
            latencyMs: result.latency_ms,
            model: result.model,
            provider: result.provider,
            ...(result.error ? { error: result.error } : {}),
          })
        } catch (error) {
          return Response.json({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    },
  ]
}
