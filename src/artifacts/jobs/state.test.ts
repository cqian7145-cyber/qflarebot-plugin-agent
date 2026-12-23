import { describe, expect, it } from 'vitest'
import { ARTIFACT_JOB_STATUSES, canTransitionArtifactJob, isTerminalArtifactJobStatus } from './state.js'

describe('artifact async job state machine', () => {
  it('defines all lifecycle states', () => {
    expect(ARTIFACT_JOB_STATUSES).toEqual([
      'queued', 'running', 'validating', 'storing', 'delivering', 'retry_wait', 'completed', 'failed', 'cancelled',
    ])
  })

  it('allows forward progress and retry recovery', () => {
    expect(canTransitionArtifactJob('queued', 'running')).toBe(true)
    expect(canTransitionArtifactJob('running', 'validating')).toBe(true)
    expect(canTransitionArtifactJob('validating', 'storing')).toBe(true)
    expect(canTransitionArtifactJob('storing', 'delivering')).toBe(true)
    expect(canTransitionArtifactJob('delivering', 'completed')).toBe(true)
    expect(canTransitionArtifactJob('retry_wait', 'queued')).toBe(true)
  })

  it('rejects terminal-state mutation and invalid backwards transitions', () => {
    expect(canTransitionArtifactJob('completed', 'running')).toBe(false)
    expect(canTransitionArtifactJob('cancelled', 'queued')).toBe(false)
    expect(canTransitionArtifactJob('queued', 'completed')).toBe(false)
    expect(isTerminalArtifactJobStatus('completed')).toBe(true)
    expect(isTerminalArtifactJobStatus('failed')).toBe(true)
    expect(isTerminalArtifactJobStatus('cancelled')).toBe(true)
    expect(isTerminalArtifactJobStatus('running')).toBe(false)
  })
})
