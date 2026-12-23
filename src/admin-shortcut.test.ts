import { describe, expect, it } from 'vitest'
import type { Session } from '@qqbot/sdk'
import { isBotAdminDirectMessage } from './admin-shortcut.js'

function session(scene: Session['scene'], userId: string): Pick<Session, 'scene' | 'userId'> {
  return { scene, userId }
}

describe('Admin Shortcut identity gate', () => {
  const admins = ['trusted-admin-openid']

  it('allows a configured Bot Admin in a QQ direct message', () => {
    expect(isBotAdminDirectMessage(session('c2c', 'trusted-admin-openid'), admins)).toBe(true)
  })

  it('rejects a non-admin even in a direct message', () => {
    expect(isBotAdminDirectMessage(session('c2c', 'ordinary-user'), admins)).toBe(false)
  })

  it('rejects a Bot Admin in a group chat', () => {
    expect(isBotAdminDirectMessage(session('group', 'trusted-admin-openid'), admins)).toBe(false)
  })

  it('rejects missing user identity', () => {
    expect(isBotAdminDirectMessage(session('c2c', ''), admins)).toBe(false)
  })

  it('rejects when the Bot Admin allowlist is empty', () => {
    expect(isBotAdminDirectMessage(session('c2c', 'trusted-admin-openid'), [])).toBe(false)
  })
})
