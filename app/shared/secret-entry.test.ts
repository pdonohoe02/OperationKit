import { describe, expect, it } from 'vitest'
import { DEFAULT_LOGIN_FIELDS, maskedTail, normalizeSecretEntry, secretEntryStoreNames } from './secret-entry'

describe('normalizeSecretEntry (obj 902617)', () => {
  it('a token is one masked field saved as NAME', () => {
    const e = normalizeSecretEntry({ name: 'APIFY_API_TOKEN', description: 'For runs' })
    expect(e).toMatchObject({ kind: 'token', label: 'APIFY_API_TOKEN', fields: [{ key: '', sensitive: true, optional: false }] })
    if ('error' in e) throw new Error(e.error)
    expect(secretEntryStoreNames(e)).toEqual(['APIFY_API_TOKEN'])
  })

  it('a login defaults to URL / username / password / TOTP / notes, each saved as NAME_<FIELD>', () => {
    const e = normalizeSecretEntry({ name: 'ACME', kind: 'login' })
    if ('error' in e) throw new Error(e.error)
    expect(e.fields).toEqual(DEFAULT_LOGIN_FIELDS)
    expect(secretEntryStoreNames(e)).toEqual(['ACME_URL', 'ACME_USERNAME', 'ACME_PASSWORD', 'ACME_TOTP', 'ACME_NOTES'])
  })

  it('custom login fields: labels become keys, secret-sounding ones are masked', () => {
    const e = normalizeSecretEntry({ name: 'BANK_PORTAL', kind: 'login', fields: ['Email', { label: 'API secret' }, { key: 'pin', label: 'PIN', optional: true }] })
    if ('error' in e) throw new Error(e.error)
    expect(e.fields.map(f => [f.key, f.sensitive, f.optional])).toEqual([['EMAIL', false, false], ['API_SECRET', true, false], ['PIN', true, true]])
  })

  it('refuses what it cannot store safely', () => {
    expect(normalizeSecretEntry({ name: 'lower' })).toHaveProperty('error')
    expect(normalizeSecretEntry({ name: 'X_KEY', kind: 'oauth' })).toHaveProperty('error')
    expect(normalizeSecretEntry({ name: 'X_KEY', fields: ['a'] })).toHaveProperty('error')
    expect(normalizeSecretEntry({ name: 'X_LOGIN', kind: 'login', fields: ['Username'] })).toHaveProperty('error')
    expect(normalizeSecretEntry({ name: 'X_LOGIN', kind: 'login', fields: ['Password', 'password'] })).toHaveProperty('error')
    expect(normalizeSecretEntry({ name: 'X_LOGIN', kind: 'login', fields: Array.from({ length: 7 }, (_, i) => `Secret ${i}`) })).toHaveProperty('error')
  })
})

describe('maskedTail', () => {
  it('shows the last 4 only for a long value, dots otherwise', () => {
    expect(maskedTail('sk-abcdefghijklmnop1234')).toBe('••••1234')
    expect(maskedTail('short-pass')).toBe('••••')
  })
})
