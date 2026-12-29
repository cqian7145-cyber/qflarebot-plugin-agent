/**
 * Unified PromptService (resolves F-02 triple-source drift & F-06 atomicity).
 *
 * Single source of truth for reading, updating, diffing, proposing, rolling back,
 * and resetting the active system prompt across Dashboard, Owner tools, `/admin`,
 * and Agent runtime.
 *
 * Resolution precedence (transparently reported via `source`):
 * 1. `d1` — active versioned prompt in `{admin_prompt_state}` / `{admin_prompt_versions}`
 * 2. `kv` — legacy runtime KV override (`config:override.system_prompt`)
 * 3. `plugin-config` — host plugin configuration (`ctx.config.system_prompt`)
 */
import type { PluginContext } from '@qqbot/sdk'
import type { AgentConfig } from '../../config/index.js'
import { readConfigOverride } from '../../runtime-config.js'
import {
  activateSystemPromptVersion,
  createSystemPromptVersion,
  getActiveSystemPrompt,
  getSystemPromptVersion,
  listSystemPromptVersions,
  resetSystemPromptOverride,
  type SystemPromptVersion,
} from '../../admin-prompt-store.js'
import {
  claimSystemPromptProposal,
  createSystemPromptProposal,
  getSystemPromptProposal,
  listSystemPromptProposals,
  markSystemPromptProposalApplied,
  releaseSystemPromptProposal,
  type SystemPromptProposal,
} from '../../admin-prompt-tools.js'

export type EffectivePromptSource = 'd1' | 'kv' | 'plugin-config'

export interface EffectivePromptState {
  content: string
  source: EffectivePromptSource
  version: number | null
  createdBy: string | null
  createdAt: number | null
  reason: string
  hasD1Override: boolean
  hasKvOverride: boolean
}

export class PromptService {
  constructor(private readonly ctx: PluginContext<AgentConfig>) {}

  async getEffective(): Promise<EffectivePromptState> {
    const [d1Active, kvOverride] = await Promise.all([
      getActiveSystemPrompt(this.ctx.db).catch(() => null),
      readConfigOverride(this.ctx.kv).catch(() => null),
    ])

    const hasKvOverride = Boolean(
      kvOverride && Object.prototype.hasOwnProperty.call(kvOverride, 'system_prompt'),
    )

    if (d1Active) {
      return {
        content: d1Active.content,
        source: 'd1',
        version: d1Active.version,
        createdBy: d1Active.created_by,
        createdAt: d1Active.created_at,
        reason: d1Active.reason ?? '',
        hasD1Override: true,
        hasKvOverride,
      }
    }

    if (hasKvOverride && typeof kvOverride?.system_prompt === 'string') {
      return {
        content: kvOverride.system_prompt,
        source: 'kv',
        version: null,
        createdBy: null,
        createdAt: null,
        reason: '',
        hasD1Override: false,
        hasKvOverride: true,
      }
    }

    return {
      content: this.ctx.config.system_prompt,
      source: 'plugin-config',
      version: null,
      createdBy: null,
      createdAt: null,
      reason: '',
      hasD1Override: false,
      hasKvOverride: false,
    }
  }

  async history(limit = 20): Promise<SystemPromptVersion[]> {
    return listSystemPromptVersions(this.ctx.db, limit)
  }

  async update(input: {
    content: string
    actorId: string
    reason?: string
    expectedVersion?: number | null
    idempotencyKey?: string
    proposalId?: string
  }): Promise<{ saved: SystemPromptVersion; previous: EffectivePromptState }> {
    const previous = await this.getEffective()
    const saved = await createSystemPromptVersion(
      this.ctx.db,
      input.content,
      input.actorId,
      input.proposalId,
      {
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      },
    )
    return { saved, previous }
  }

  async rollback(input: {
    version: number
    expectedVersion?: number | null
  }): Promise<{ restored: SystemPromptVersion | null; previous: EffectivePromptState }> {
    const previous = await this.getEffective()
    const restored = await activateSystemPromptVersion(
      this.ctx.db,
      input.version,
      input.expectedVersion,
    )
    return { restored, previous }
  }

  async reset(input?: {
    expectedVersion?: number | null
  }): Promise<{ previous: EffectivePromptState }> {
    const previous = await this.getEffective()
    await resetSystemPromptOverride(this.ctx.db, input?.expectedVersion)
    return { previous }
  }

  async diff(fromVersion: number | null, toVersion: number | null): Promise<{
    from: { version: number | null; source: string; chars: number }
    to: { version: number | null; source: string; chars: number }
    addedLines: string[]
    removedLines: string[]
  }> {
    const current = await this.getEffective()
    const load = async (ver: number | null) => {
      if (ver === null) return { version: current.version, source: current.source, content: current.content }
      const row = await getSystemPromptVersion(this.ctx.db, ver)
      if (!row) throw new Error(`系统提示词 v${ver} 不存在`)
      return { version: row.version, source: 'd1', content: row.content }
    }
    const [a, b] = await Promise.all([load(fromVersion), load(toVersion)])
    const aLines = a.content.split('\n')
    const bLines = b.content.split('\n')
    const aSet = new Set(aLines)
    const bSet = new Set(bLines)
    return {
      from: { version: a.version, source: a.source, chars: a.content.length },
      to: { version: b.version, source: b.source, chars: b.content.length },
      addedLines: bLines.filter((line) => !aSet.has(line)).slice(0, 80),
      removedLines: aLines.filter((line) => !bSet.has(line)).slice(0, 80),
    }
  }

  async propose(input: {
    content: string
    reason: string
    actorId: string
  }): Promise<SystemPromptProposal> {
    return createSystemPromptProposal(this.ctx.db, input)
  }

  async listProposals(limit = 10): Promise<SystemPromptProposal[]> {
    return listSystemPromptProposals(this.ctx.db, limit)
  }

  async getProposal(id: string): Promise<SystemPromptProposal | null> {
    return getSystemPromptProposal(this.ctx.db, id)
  }

  async applyProposal(input: {
    proposalId: string
    actorId: string
    expectedVersion?: number | null
  }): Promise<{ saved: SystemPromptVersion; proposal: SystemPromptProposal }> {
    const proposal = await getSystemPromptProposal(this.ctx.db, input.proposalId)
    if (!proposal || proposal.created_by !== input.actorId) {
      throw new Error('没有找到由当前 Owner 创建的待确认提案。')
    }
    if (proposal.status === 'applied') {
      throw new Error('这个提示词提案已经应用过。')
    }
    if (proposal.status !== 'pending' && proposal.status !== 'applying') {
      throw new Error(`提案当前状态为 ${proposal.status}，不能应用。`)
    }
    const claimed = await claimSystemPromptProposal(this.ctx.db, input.proposalId, input.actorId)
    if (!claimed) {
      throw new Error('提案已被处理或状态已变化，请重新查看提案。')
    }
    try {
      const saved = await createSystemPromptVersion(
        this.ctx.db,
        proposal.content,
        input.actorId,
        input.proposalId,
        {
          reason: proposal.reason || `应用提案 ${input.proposalId}`,
          ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        },
      )
      await markSystemPromptProposalApplied(this.ctx.db, input.proposalId)
      return { saved, proposal }
    } catch (error) {
      await releaseSystemPromptProposal(this.ctx.db, input.proposalId).catch(() => undefined)
      throw error
    }
  }
}
