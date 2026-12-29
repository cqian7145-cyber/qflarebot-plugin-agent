/**
 * Control Plane V2.0 contracts.
 *
 * Shared types across all three management entrypoints:
 * - owner_tool (Owner QQ private chat natural-language tools)
 * - dashboard (Web admin panel HTTP routes)
 * - admin_command (QQ /admin deterministic shortcut commands)
 */
import type { Logger, PluginContext } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import type { ResolvedPrincipal } from '../authorization/principal.js'

export type ControlEntrypoint = 'owner_tool' | 'dashboard' | 'admin_command' | 'system'

export type ControlRiskLevel = 'read' | 'write' | 'high_risk'

export interface ControlOperationMeta {
  /** Canonical operation name, e.g. `prompt.update`, `task.create`, `model.switch`. */
  name: string
  title: string
  description: string
  domain:
    | 'prompt'
    | 'persona'
    | 'model'
    | 'memory'
    | 'mcp'
    | 'skills'
    | 'tools'
    | 'tasks'
    | 'runtime'
    | 'audit'
    | 'qq'
  risk: ControlRiskLevel
  /** Required capability scope(s) to invoke this operation. */
  requiredCapabilities: readonly string[]
  /** Whether this operation is allowed from natural-language Owner tools. */
  allowOwnerTool: boolean
  /** Whether this operation is allowed from Dashboard API routes. */
  allowDashboard: boolean
  /** Whether this operation is allowed from `/admin` shortcut commands. */
  allowAdminCommand: boolean
  /** If true, writes a mandatory record to `{control_audit}` regardless of `enable_audit`. */
  auditRequired: boolean
  /** Target entity type for audit records (e.g. `prompt`, `task`, `model`, `mcp_server`). */
  targetType?: string
  /** Whether explicit confirmation flag is required (e.g. destructive/global actions). */
  requiresConfirmation?: boolean
}

export interface ControlDispatchContext {
  ctx: PluginContext<AgentConfig>
  principal: ResolvedPrincipal
  entrypoint: ControlEntrypoint
  runId?: string
  idempotencyKey?: string
  confirmed?: boolean
  logger?: Logger
}

export interface ControlResult<T = unknown> {
  ok: boolean
  data?: T
  error?: {
    code: string
    message: string
    retryable?: boolean
  }
  replayed?: boolean
  auditId?: string
}

export interface ControlOperation<TInput = any, TOutput = any> {
  meta: ControlOperationMeta
  /** Optional target ID extractor for durable audit records. */
  getTargetId?: (input: any, output?: any) => string
  /** Optional snapshot reader recorded as `before_json` in audit ledger. */
  readBefore?: (context: ControlDispatchContext, input: any) => Promise<unknown>
  /** Optional snapshot builder recorded as `after_json` in audit ledger. */
  describeAfter?: (output: any) => unknown
  execute: (context: ControlDispatchContext, input: TInput) => Promise<ControlResult<TOutput>>
}
