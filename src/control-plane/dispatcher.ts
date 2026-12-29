/**
 * Unified Control Plane Dispatcher.
 *
 * Every administrative call flows through:
 * 1. Operation lookup
 * 2. Authorization (entrypoint + RBAC + capability + confirmation)
 * 3. Optional `before` snapshot read
 * 4. Idempotency check (for mutations with `idempotencyKey`)
 * 5. Service execution
 * 6. Mandatory durable audit record in `{control_audit}` (independent of `enable_audit`)
 */
import type { ControlDispatchContext, ControlResult } from './contracts.js'
import { authorizeControlOperation } from './authorization.js'
import { recordControlAudit } from './audit.js'
import { runWithControlIdempotency } from './idempotency.js'
import type { OperationRegistry } from './operation-registry.js'

function hasWritableDb(db: unknown): boolean {
  return Boolean(db && typeof db === 'object' && typeof (db as { run?: unknown }).run === 'function')
}

export class ControlPlaneDispatcher {
  constructor(private readonly registry: OperationRegistry) {}

  async dispatch<TInput = Record<string, unknown>, TOutput = unknown>(
    operationName: string,
    context: ControlDispatchContext,
    input: TInput,
  ): Promise<ControlResult<TOutput>> {
    const operation = this.registry.get(operationName)
    if (!operation) {
      return {
        ok: false,
        error: {
          code: 'unknown_operation',
          message: `未知的控制平面操作：${operationName}`,
          retryable: false,
        },
      }
    }

    const logger = context.logger ?? context.ctx.logger
    const targetIdGuess = operation.getTargetId ? operation.getTargetId(input) : ''

    const writeAudit = async (params: {
      status: 'success' | 'failed' | 'denied' | 'conflict'
      targetId?: string
      before?: unknown
      after?: unknown
      errorCode?: string
      errorMessage?: string
    }): Promise<string | undefined> => {
      if (!operation.meta.auditRequired && params.status !== 'denied') return undefined
      if (!hasWritableDb(context.ctx.db)) return undefined
      try {
        return await recordControlAudit(context.ctx.db, {
          actorId: context.principal.userId || '(unknown)',
          actorRole: context.principal.role,
          entrypoint: context.entrypoint,
          operation: operationName,
          targetType: operation.meta.targetType ?? operation.meta.domain,
          targetId: params.targetId ?? targetIdGuess,
          before: params.before,
          after: params.after,
          status: params.status,
          ...(params.errorCode ? { errorCode: params.errorCode } : {}),
          ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
          ...(context.runId ? { runId: context.runId } : {}),
          ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        })
      } catch (error) {
        logger.warn('控制平面审计写入失败', {
          operation: operationName,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
    }

    // 1. Authorization
    const auth = authorizeControlOperation(
      context.principal,
      context.entrypoint,
      operation.meta,
      context.confirmed,
    )
    if (!auth.allowed) {
      const auditId = await writeAudit({
        status: 'denied',
        errorCode: auth.code ?? 'permission_denied',
        errorMessage: auth.reason ?? '权限拒绝',
      })
      return {
        ok: false,
        error: {
          code: auth.code ?? 'permission_denied',
          message: auth.reason ?? '权限拒绝',
          retryable: false,
        },
        ...(auditId ? { auditId } : {}),
      }
    }

    // 2. Capture `before` snapshot (best-effort)
    let before: unknown = undefined
    if (operation.meta.auditRequired && operation.readBefore) {
      before = await operation.readBefore(context, input).catch(() => undefined)
    }

    // 3. Execute with optional idempotency
    const run = async (): Promise<ControlResult<TOutput>> => {
      try {
        const result = (await operation.execute(context, input)) as ControlResult<TOutput>
        const targetId = operation.getTargetId
          ? operation.getTargetId(input, result.data)
          : targetIdGuess
        if (result.ok) {
          const after = operation.describeAfter
            ? operation.describeAfter(result.data)
            : result.data
          const auditId = await writeAudit({ status: 'success', targetId, before, after })
          return auditId ? { ...result, auditId } : result
        }
        const status = result.error?.code === 'version_conflict' ? 'conflict' : 'failed'
        const auditId = await writeAudit({
          status,
          targetId,
          before,
          errorCode: result.error?.code ?? 'operation_failed',
          errorMessage: result.error?.message ?? '操作失败',
        })
        return auditId ? { ...result, auditId } : result
      } catch (error) {
        const code = (error as { code?: string })?.code ?? 'internal_error'
        const message = error instanceof Error ? error.message : String(error)
        const status = code === 'version_conflict' ? 'conflict' : 'failed'
        const auditId = await writeAudit({
          status,
          before,
          errorCode: code,
          errorMessage: message,
        })
        return {
          ok: false,
          error: { code, message, retryable: false },
          ...(auditId ? { auditId } : {}),
        }
      }
    }

    if (operation.meta.risk !== 'read' && context.idempotencyKey && hasWritableDb(context.ctx.db)) {
      return runWithControlIdempotency(
        context.ctx.db,
        {
          idempotencyKey: context.idempotencyKey,
          operation: operationName,
          actorId: context.principal.userId,
          payload: input,
        },
        run,
      )
    }

    return run()
  }
}
