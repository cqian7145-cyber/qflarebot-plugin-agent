import { describe, expect, it } from 'vitest'
import { createOwnerPromptTools } from './admin-prompt-tools.js'
import type { ToolExecutionContext } from './tools/types.js'

function context(scene: string, actorId: string): ToolExecutionContext {
  return { scene, actorId } as unknown as ToolExecutionContext
}

describe('Owner prompt tools', () => {
  const tools = createOwnerPromptTools('owner-openid', ['owner-openid'], 'fallback prompt')

  it('registers only read, history and proposal tools', () => {
    expect(tools.map((tool) => tool.definition.name)).toEqual([
      'prompt.get',
      'prompt.history',
      'prompt.propose_update',
    ])
  })

  it('rejects group execution even when the actor is the configured Owner', async () => {
    for (const tool of tools) {
      const result = await tool.execute(context('group', 'owner-openid'))
      expect(result.status).toBe('permission_denied')
    }
  })

  it('rejects a different user in private chat', async () => {
    for (const tool of tools) {
      const result = await tool.execute(context('c2c', 'forged-openid'))
      expect(result.status).toBe('permission_denied')
    }
  })

  it('does not register any direct-apply tool', () => {
    expect(tools.some((tool) => tool.definition.name === 'prompt.apply')).toBe(false)
  })
})
