/**
 * loopKeyFingerprint (obj 902218): the idempotency binding of a started loop.
 * obj 902541: the principal goes in as plain row ids and a bot slug only.
 */
import { describe, it, expect } from 'vitest'
import { loopKeyFingerprint, parseLoopIdempotencyKey } from './dedupe.js'

describe('loopKeyFingerprint', () => {
  it('is stable for the same caller, workspace and key, and 40 hex chars long', () => {
    const a = loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'operation-kit-dev' }, 'acme', 'retry-1')
    expect(a).toMatch(/^[0-9a-f]{40}$/)
    expect(loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'operation-kit-dev' }, 'acme', 'retry-1')).toBe(a)
  })

  it('keeps the format it had before, so loops started earlier are still found by their key', () => {
    // sha256("user:3|key:-|bot:-\0acme\0retry-1"), first 40 hex chars: the pre-902541 shape.
    expect(loopKeyFingerprint({ userId: 3 }, 'acme', 'retry-1')).toBe('40e976a43e367da248b032ecd7bb4688e50c34fb')
    expect(loopKeyFingerprint({ userId: 3, keyId: null, bot: null }, 'acme', 'retry-1')).toBe('40e976a43e367da248b032ecd7bb4688e50c34fb')
  })

  it('differs per person, API key, bot, workspace and key', () => {
    const base = loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'dev' }, 'acme', 'k')
    expect(loopKeyFingerprint({ userId: 4, keyId: 9, bot: 'dev' }, 'acme', 'k')).not.toBe(base)
    expect(loopKeyFingerprint({ userId: 3, keyId: 10, bot: 'dev' }, 'acme', 'k')).not.toBe(base)
    expect(loopKeyFingerprint({ userId: 3, keyId: null, bot: 'dev' }, 'acme', 'k')).not.toBe(base)
    expect(loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'cto' }, 'acme', 'k')).not.toBe(base)
    expect(loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'dev' }, 'other', 'k')).not.toBe(base)
    expect(loopKeyFingerprint({ userId: 3, keyId: 9, bot: 'dev' }, 'acme', 'k2')).not.toBe(base)
  })

  it('takes an MCP OAuth connection (negative grant id) without throwing, distinct from the key with that number', () => {
    const oauth = loopKeyFingerprint({ userId: 3, keyId: -9 }, 'acme', 'k')
    expect(oauth).toMatch(/^[0-9a-f]{40}$/)
    expect(loopKeyFingerprint({ userId: 3, keyId: -9 }, 'acme', 'k')).toBe(oauth)
    expect(loopKeyFingerprint({ userId: 3, keyId: 9 }, 'acme', 'k')).not.toBe(oauth)
    expect(loopKeyFingerprint({ userId: 3, keyId: -10 }, 'acme', 'k')).not.toBe(oauth)
  })

  it('refuses a principal that is not a plain id or bot slug', () => {
    expect(() => loopKeyFingerprint({ userId: Number.NaN }, 'acme', 'k')).toThrow(/invalid id/)
    expect(() => loopKeyFingerprint({ userId: -1 }, 'acme', 'k')).toThrow(/invalid id/)
    expect(() => loopKeyFingerprint({ userId: 1.5 }, 'acme', 'k')).toThrow(/invalid id/)
    expect(() => loopKeyFingerprint({ userId: 'cc_live_abc' as unknown as number }, 'acme', 'k')).toThrow(/invalid id/)
    expect(() => loopKeyFingerprint({ userId: 1, keyId: 'x' as unknown as number }, 'acme', 'k')).toThrow(/invalid id/)
    expect(() => loopKeyFingerprint({ userId: 1, bot: 'a b|key:7' }, 'acme', 'k')).toThrow(/invalid bot slug/)
  })
})

describe('parseLoopIdempotencyKey', () => {
  it('returns null for no key, the trimmed key, and refuses spaces or overlong keys', () => {
    expect(parseLoopIdempotencyKey(undefined)).toBeNull()
    expect(parseLoopIdempotencyKey('')).toBeNull()
    expect(parseLoopIdempotencyKey(' abc ')).toBe('abc')
    expect(() => parseLoopIdempotencyKey('a b')).toThrow()
    expect(() => parseLoopIdempotencyKey('x'.repeat(121))).toThrow()
  })
})
