/**
 * Control Plane V2.0 & Automation Center Admin API routes (all `auth: 'admin'`).
 *
 * Exposes the exact same Control Plane operations & durable audit ledger
 * used by Owner natural-language tools and QQ `/admin` commands.
 */
import type { PluginContext, Route } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import { resolvePrincipal } from '../authorization/principal.js'
import { getControlPlane } from '../control-plane/index.js'
import { PromptService } from '../control-plane/services/prompt.js'
import type { ControlResult } from '../control-plane/contracts.js'

function adminPrincipal(ctx: PluginContext<AgentConfig>) {
  return resolvePrincipal(
    { scene: 'admin', userId: 'admin', isAdminPanel: true },
    ctx.config,
    ctx.botAdmins ?? [],
  )
}

function toJsonResponse(result: ControlResult<unknown>): Response {
  if (result.ok) {
    return Response.json({
      ok: true,
      data: result.data,
      ...(result.replayed ? { replayed: true } : {}),
      ...(result.auditId ? { auditId: result.auditId } : {}),
    })
  }
  const code = result.error?.code ?? 'operation_failed'
  const status =
    code === 'not_found'
      ? 404
      : code === 'version_conflict' || code === 'idempotency_mismatch' || code === 'idempotency_conflict'
        ? 409
        : code === 'owner_required' || code === 'capability_denied' || code === 'entrypoint_denied' || code === 'admin_required'
          ? 403
          : 400
  return Response.json(
    {
      ok: false,
      error: result.error?.message ?? '操作失败',
      code,
      ...(result.auditId ? { auditId: result.auditId } : {}),
    },
    { status },
  )
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export function createControlPlaneRoutes(): Route<AgentConfig>[] {
  const plane = getControlPlane()

  return [
    // ==================== Prompt Service ====================
    {
      method: 'GET',
      path: '/api/prompt',
      auth: 'admin',
      handler: async ({ ctx }) => {
        const svc = new PromptService(ctx)
        const [effective, history, proposals] = await Promise.all([
          svc.getEffective(),
          svc.history(20).catch(() => []),
          svc.listProposals(10).catch(() => []),
        ])
        return Response.json({
          ok: true,
          effective,
          history: history.map((r) => ({
            version: r.version,
            createdBy: r.created_by,
            createdAt: r.created_at,
            reason: r.reason ?? '',
            chars: r.content.length,
          })),
          proposals,
        })
      },
    },
    {
      method: 'POST',
      path: '/api/prompt',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const body = await readJsonObject(request)
        if (!body) return Response.json({ ok: false, error: '请求体必须是合法 JSON 对象' }, { status: 400 })
        const content = typeof body['content'] === 'string' ? body['content'] : ''
        if (!content.trim()) return Response.json({ ok: false, error: '系统提示词不能为空' }, { status: 400 })
        const idempotencyKey =
          typeof body['idempotencyKey'] === 'string'
            ? body['idempotencyKey'].trim() || undefined
            : request.headers.get('idempotency-key')?.trim() || undefined
        const expectedVersion =
          body['expectedVersion'] === null
            ? null
            : typeof body['expectedVersion'] === 'number'
              ? body['expectedVersion']
              : undefined

        const result = await plane.dispatch(
          'prompt.update',
          {
            ctx,
            principal: adminPrincipal(ctx),
            entrypoint: 'dashboard',
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
          {
            content,
            ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/prompt/rollback',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const body = await readJsonObject(request)
        if (!body) return Response.json({ ok: false, error: '请求体必须是合法 JSON 对象' }, { status: 400 })
        const result = await plane.dispatch(
          'prompt.rollback',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          {
            version: body['version'],
            ...(body['expectedVersion'] !== undefined ? { expectedVersion: body['expectedVersion'] } : {}),
          },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/prompt/reset',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const body = (await readJsonObject(request)) ?? {}
        const result = await plane.dispatch(
          'prompt.reset',
          {
            ctx,
            principal: adminPrincipal(ctx),
            entrypoint: 'dashboard',
            confirmed: body['confirmed'] !== false,
          },
          {
            ...(body['expectedVersion'] !== undefined ? { expectedVersion: body['expectedVersion'] } : {}),
          },
        )
        return toJsonResponse(result)
      },
    },

    // ==================== Automation Center / Tasks ====================
    {
      method: 'GET',
      path: '/api/tasks',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const url = new URL(request.url)
        const includeCancelled = url.searchParams.get('includeCancelled') === 'true'
        const result = await plane.dispatch(
          'task.list',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { includeCancelled, limit: 100 },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const body = await readJsonObject(request)
        if (!body) return Response.json({ ok: false, error: '请求体必须是合法 JSON 对象' }, { status: 400 })
        const idempotencyKey = request.headers.get('idempotency-key')?.trim() || undefined
        const result = await plane.dispatch(
          'task.create',
          {
            ctx,
            principal: adminPrincipal(ctx),
            entrypoint: 'dashboard',
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
          body,
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks/:id',
      auth: 'admin',
      handler: async ({ ctx, params, request }) => {
        const body = await readJsonObject(request)
        if (!body) return Response.json({ ok: false, error: '请求体必须是合法 JSON 对象' }, { status: 400 })
        const id = params['id']?.trim() ?? ''
        const result = await plane.dispatch(
          'task.update',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { ...body, id },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks/:id/pause',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const result = await plane.dispatch(
          'task.pause',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { id: params['id']?.trim() ?? '' },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks/:id/resume',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const result = await plane.dispatch(
          'task.resume',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { id: params['id']?.trim() ?? '' },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks/:id/trigger',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const result = await plane.dispatch(
          'task.trigger',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { id: params['id']?.trim() ?? '' },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'POST',
      path: '/api/tasks/:id/redeliver',
      auth: 'admin',
      handler: async ({ ctx, params, request }) => {
        const body = (await readJsonObject(request)) ?? {}
        const runId = typeof body['runId'] === 'string' && body['runId'].trim()
          ? body['runId'].trim()
          : params['id']?.trim() ?? ''
        const result = await plane.dispatch(
          'task.redeliver',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { runId, allowUnknown: body['allowUnknown'] === true },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'GET',
      path: '/api/tasks/:id/runs',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const result = await plane.dispatch(
          'task.runs',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { id: params['id']?.trim() ?? '', limit: 30 },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'DELETE',
      path: '/api/tasks/:id',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const result = await plane.dispatch(
          'task.cancel',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          { id: params['id']?.trim() ?? '' },
        )
        return toJsonResponse(result)
      },
    },

    // ==================== Control Audit & Runtime ====================
    {
      method: 'GET',
      path: '/api/audit',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const url = new URL(request.url)
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const operation = url.searchParams.get('operation')?.trim() || undefined
        const status = url.searchParams.get('status')?.trim() || undefined
        const result = await plane.dispatch(
          'audit.list',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          {
            limit: Number.isFinite(limit) ? limit : 50,
            ...(operation ? { operation } : {}),
            ...(status ? { status } : {}),
          },
        )
        return toJsonResponse(result)
      },
    },
    {
      method: 'GET',
      path: '/api/runtime/status',
      auth: 'admin',
      handler: async ({ ctx }) => {
        const result = await plane.dispatch(
          'runtime.status',
          { ctx, principal: adminPrincipal(ctx), entrypoint: 'dashboard' },
          {},
        )
        return toJsonResponse(result)
      },
    },
  ]
}
