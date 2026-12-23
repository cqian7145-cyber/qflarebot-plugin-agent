import { describe, expect, it } from 'vitest'
import { createOwnerPromptTools } from './admin-prompt-tools.js'
import type { ToolExecutionContext } from './tools/types.js'

function context(scene: string, actorId: string): ToolExecutionContext {
  return { scene, actorId, logger: { debug() {}, info() {}, warn() {}, error() {} } } as unknown as ToolExecutionContext
}

describe('Owner prompt tools', () => {
  const tools = createOwnerPromptTools('owner-openid', ['owner-openid'], 'fallback prompt')

  it('registers only read, history and proposal tools', () => {
    expect(tools.map((tool) => tool.definition.name)).toEqual([
      'prompt.update',
      'owner.send_group_message',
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

  it('allows only the verified Owner to send a proactive group message from private chat', async () => {
    const calls: Array<{ groupId: string; message: string }> = []
    const ownerTools = createOwnerPromptTools('owner-openid', ['owner-openid'], 'fallback prompt',
      async (groupId, message) => {
        calls.push({ groupId, message })
        return { ok: true, messageId: 'sent-message-id' }
      })
    const tool = ownerTools.find((item) => item.definition.name === 'owner.send_group_message')
    expect(tool).toBeDefined()
    const result = await tool!.execute({
      ...context('c2c', 'owner-openid'),
      input: { group_id: 'group-openid-1', message: '今晚八点集合。' },
    })
    expect(result.status).toBe('success')
    expect(calls).toEqual([{ groupId: 'group-openid-1', message: '今晚八点集合。' }])
  })

  it('rejects group-message tool calls from non-Owner and group contexts', async () => {
    const send = async () => ({ ok: true, messageId: 'should-not-send' })
    const ownerTools = createOwnerPromptTools('owner-openid', ['owner-openid'], 'fallback prompt', send)
    const tool = ownerTools.find((item) => item.definition.name === 'owner.send_group_message')!
    for (const deniedContext of [context('group', 'owner-openid'), context('c2c', 'other-user')]) {
      const result = await tool.execute({
        ...deniedContext,
        input: { group_id: 'group-openid-1', message: 'unauthorized' },
      })
      expect(result.status).toBe('permission_denied')
    }
  })

  it('does not register any direct-apply tool', () => {
    expect(tools.some((tool) => tool.definition.name === 'prompt.apply')).toBe(false)
  })
})
