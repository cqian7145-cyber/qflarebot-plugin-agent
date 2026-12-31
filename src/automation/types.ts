/**
 * Structured Scheduled Task & Delivery contracts (Automation Center V2.0).
 *
 * Core principle: Execution and delivery are decoupled.
 * Task prompts describe ONLY what to research/generate.
 * Destination, format, retry policy, and authorization are structured metadata
 * executed deterministically by the backend Delivery Engine.
 */
import type { ReplyScene } from '../types.js'
import type { PrincipalRole } from '../authorization/principal.js'

export const TASK_POLICY_VERSION = 1

export type TaskDeliveryFormat = 'text' | 'markdown'

export type TaskRunStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'GENERATED'
  | 'GENERATION_FAILED'
  | 'DELIVERING'
  | 'DELIVERED'
  | 'DELIVERY_FAILED'
  | 'DELIVERY_UNKNOWN'
  | 'AUTH_DENIED'

export type OutboxStatus = 'PENDING' | 'DELIVERING' | 'DELIVERED' | 'FAILED' | 'UNKNOWN'

export interface TaskAuthoritySnapshot {
  creatorId: string
  creatorRole: PrincipalRole
  grantedCapabilities: string[]
  /** Target scope in `<scene>:<targetId>` format. */
  targetScope: string
  policyVersion: number
  createdAt: number
}

export interface TaskDeliveryConfig {
  enabled: boolean
  channel: 'qq'
  scene: ReplyScene
  targetId: string
  format: TaskDeliveryFormat
  retryLimit: number
}

export interface ScheduledTaskRecord {
  id: string
  name: string
  conversation: string
  scene: ReplyScene
  targetId: string
  prompt: string
  dueAt: number
  repeatSeconds: number | null
  cronExpr: string | null
  timezone: string
  model: string | null
  allowedTools: string[]
  skills: string[]
  timeoutMs: number
  authority: TaskAuthoritySnapshot | null
  delivery: TaskDeliveryConfig | null
  status: string
  enabled: boolean
  createdBy: string
  createdAt: number
  lastRunAt: number | null
  lastSuccessAt: number | null
  lastDeliveryAt: number | null
  consecutiveFailures: number
  lastError: string | null
  updatedAt: number
}

export interface ScheduleRunRow {
  id: string
  task_id: string
  scheduled_at: number
  idempotency_key: string
  status: TaskRunStatus
  generated_content: string | null
  checkpoint_json?: string | null
  resume_count?: number
  error_message: string | null
  delivery_attempts: number
  last_message_id: string | null
  authority_check_json: string | null
  started_at: number | null
  generated_at: number | null
  delivered_at: number | null
  updated_at: number
}

export interface DeliveryOutboxRow {
  idempotency_key: string
  run_id: string
  task_id: string
  channel: string
  scene: ReplyScene
  target_id: string
  format: TaskDeliveryFormat
  part_index: number
  content: string
  status: OutboxStatus
  attempts: number
  max_attempts: number
  next_retry_at: number | null
  lease_owner: string | null
  lease_expires_at: number | null
  message_id: string | null
  error_message: string | null
  created_at: number
  updated_at: number
}
