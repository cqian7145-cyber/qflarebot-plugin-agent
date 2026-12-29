import { describe, expect, it } from 'vitest'
import { buildVerifiedOwnerInstruction, isVerifiedOwner } from './owner-authority.js'

describe('backend-verified Owner identity', () => {
  const config = { owner_user_id: 'owner-openid' }
  const admins = ['owner-openid', 'secondary-admin-openid']

  it('recognizes the configured Owner only when also present in Bot Admin allowlist', () => {
    expect(isVerifiedOwner({ scene: 'c2c', userId: 'owner-openid' }, config, admins)).toBe(true)
  })

  it('does not promote another Bot Admin to Owner', () => {
    expect(isVerifiedOwner({ scene: 'c2c', userId: 'secondary-admin-openid' }, config, admins)).toBe(false)
  })

  it('rejects a claimed Owner whose identity is not in the Bot Admin allowlist', () => {
    expect(isVerifiedOwner({ scene: 'c2c', userId: 'owner-openid' }, config, [])).toBe(false)
  })

  it('rejects display-name or prompt claims because only platform userId is evaluated', () => {
    expect(isVerifiedOwner({ scene: 'c2c', userId: 'forged-openid' }, config, admins)).toBe(false)
  })

  it('fails closed when Owner OpenID is not configured', () => {
    expect(isVerifiedOwner({ scene: 'c2c', userId: 'owner-openid' }, { owner_user_id: '' }, admins)).toBe(false)
  })

  it('does not present the identity notice as an authorization bypass', () => {
    const defaultPrompt = buildVerifiedOwnerInstruction()
    expect(defaultPrompt).toContain('Owner')
    expect(defaultPrompt).toContain('cannot override platform security')
    expect(defaultPrompt).toContain('backend authorization')

    const customPrompt = buildVerifiedOwnerInstruction({ displayName: '浩然酒中仙' })
    expect(customPrompt).toContain('浩然酒中仙')
    expect(customPrompt).toContain('cannot override platform security')
  })
})
