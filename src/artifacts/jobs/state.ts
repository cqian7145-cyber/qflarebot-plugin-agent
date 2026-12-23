/** Durable Artifact Job state machine. */
export const ARTIFACT_JOB_STATUSES = ['queued','running','validating','storing','delivering','retry_wait','completed','failed','cancelled'] as const
export type ArtifactJobStatus = typeof ARTIFACT_JOB_STATUSES[number]
export type ArtifactJobStage = 'queued'|'generating'|'validating'|'storing'|'delivering'|'completed'|'failed'
export interface ArtifactJobPayload {
  format: 'docx'|'pdf'|'pptx'|'xlsx'
  filename?: string
  spec: unknown
  deliver: boolean
  caption?: string
  actor: { userId: string; conversationId: string; scene: string; targetId: string; runId: string; isBotAdmin: boolean }
}
export interface ArtifactJobRecord {
  id: string; user_id: string; user_conversation: string; status: ArtifactJobStatus
  stage: ArtifactJobStage; payload_json: string; artifact_id: string|null; filename: string|null
  error_message: string|null; attempt: number; max_attempts: number; lease_owner: string|null
  lease_expires_at: number|null; progress: number; created_at: number; updated_at: number
  next_run_at: number; completed_at: number|null
}
export function isTerminalArtifactJobStatus(status: ArtifactJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}
export function canTransitionArtifactJob(from: ArtifactJobStatus, to: ArtifactJobStatus): boolean {
  const allowed: Record<ArtifactJobStatus, readonly ArtifactJobStatus[]> = {
    queued: ['running','cancelled'], running: ['validating','storing','delivering','completed','retry_wait','failed'],
    validating: ['storing','retry_wait','failed'], storing: ['delivering','completed','retry_wait','failed'],
    delivering: ['completed','retry_wait','failed'], retry_wait: ['queued','running','failed','cancelled'],
    completed: [], failed: ['queued'], cancelled: [],
  }
  return allowed[from].includes(to)
}
