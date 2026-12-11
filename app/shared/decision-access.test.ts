import { describe, expect, it } from 'vitest'
import { accessWordingErrors, optionAccessNeeds, optionMentionsAccess, accessNeedsPhrase } from './decision-access.js'

const o = (label: string, next = '') => ({ label, next })

describe('optionAccessNeeds (obj 902654)', () => {
  it('reads the #902643 option: Gmail, read-only', () => {
    const needs = optionAccessNeeds(o('Add Gmail read access, then re-run', 'Once read access is on the card, I re-run the sweep.'))
    expect(needs).toEqual([{ connector: 'google-workspace', area: 'gmail', label: 'Gmail', level: 'read' }])
    expect(accessNeedsPhrase(needs)).toBe('Gmail (read-only)')
  })
  it('finds Sheets, Drive and Slack, and keeps write only when asked', () => {
    expect(optionAccessNeeds(o('Grant Google Sheets write access'))[0]).toMatchObject({ area: 'sheets', level: 'write' })
    expect(optionAccessNeeds(o('Connect Slack', 'I post the digest once Slack is connected.'))[0]).toMatchObject({ connector: 'slack' })
    expect(optionAccessNeeds(o('Give the card Drive access'))[0]).toMatchObject({ area: 'drive', level: 'read' })
  })
  it('names several services in the label order', () => {
    const needs = optionAccessNeeds(o('Add Gmail and Google Sheets read access'))
    expect(needs.map(n => n.label)).toEqual(['Gmail', 'Google Sheets'])
  })
  it('ignores options that are not about access', () => {
    expect(optionAccessNeeds(o('Send today', 'I send the batch and report the bounce rate.'))).toEqual([])
    expect(optionAccessNeeds(o('Hold the sheet for review', 'I update the Google Sheet tomorrow.'))).toEqual([])
    expect(optionMentionsAccess(o('Add a login page', 'I build the login form.'))).toBe(false)
    expect(optionMentionsAccess(o('Connect the dots later'))).toBe(false)
  })
})

describe('accessWordingErrors (obj 902654)', () => {
  it('refuses "once access is on the card" with no service named', () => {
    const errs = accessWordingErrors([
      { key: 'A', label: 'Add read access, then re-run', next: 'Once read access is on the card, I re-run the sweep.' },
      { key: 'B', label: 'Skip it', next: 'I close the card.' },
    ])
    expect(errs).toHaveLength(1)
    expect(errs[0]).toMatch(/option A/)
    expect(errs[0]).toMatch(/Connect button/)
  })
  it('accepts the same option once it names Gmail', () => {
    expect(accessWordingErrors([{ key: 'A', label: 'Add Gmail read access, then re-run', next: 'Once read access is on the card, I re-run the sweep.' }])).toEqual([])
  })
})
