import { describe, it, expect } from 'vitest'
import { describeCronLocal, formatLocalTime, localScheduleToClock } from './format'

// obj 902559 — every time on the Workflows page is the viewer's local time with UTC noted.
// A fixed zone (America/New_York, UTC-5 in December, UTC-4 in July) keeps these deterministic.
const TZ = 'America/New_York'
const NOW = Date.parse('2026-12-07T14:05:00Z') // Mon Dec 7, 9:05 AM in New York

describe('formatLocalTime', () => {
  it('labels the local time and puts UTC + the relative time in the tooltip', () => {
    expect(formatLocalTime('2026-12-07T14:28:00Z', { now: NOW, timeZone: TZ })).toEqual({
      label: 'Today, 9:28 AM',
      title: 'Dec 7, 2026, 14:28 UTC · in 23 minutes',
    })
  })

  it('says the LOCAL day: 02:00 UTC on Dec 8 is still today, 9 PM, in New York', () => {
    expect(formatLocalTime('2026-12-08T02:00:00Z', { now: NOW, timeZone: TZ }).label).toBe('Today, 9:00 PM')
    expect(formatLocalTime('2026-12-08T15:00:00Z', { now: NOW, timeZone: TZ }).label).toBe('Tomorrow, 10:00 AM')
    expect(formatLocalTime('2026-12-06T20:00:00Z', { now: NOW, timeZone: TZ }).label).toBe('Yesterday, 3:00 PM')
  })

  it('an older time names its date and leaves out a second date in the tooltip', () => {
    expect(formatLocalTime('2026-12-01T02:00:00Z', { now: NOW, timeZone: TZ })).toEqual({ label: 'Nov 30, 9:00 PM', title: 'Dec 1, 2026, 02:00 UTC' })
    expect(formatLocalTime('2025-06-01T12:00:00Z', { now: NOW, timeZone: TZ }).label).toBe('Jun 1, 2025, 8:00 AM')
  })

  it('a missing time is a dash', () => {
    expect(formatLocalTime(null)).toEqual({ label: '—', title: '' })
  })
})

describe('describeCronLocal', () => {
  it('a UTC cron reads in the viewer\'s time with UTC beside it', () => {
    expect(describeCronLocal('0 14 * * *', { clockTz: 'UTC', timeZone: TZ, now: NOW })).toBe('Every day at 9:00 AM (your time) / 14:00 UTC')
  })

  it('moves the weekday when the local time is the day before', () => {
    expect(describeCronLocal('0 2 * * 2', { clockTz: 'UTC', timeZone: TZ, now: NOW })).toBe('Every Monday at 9:00 PM (your time) / 02:00 UTC')
    expect(describeCronLocal('0 2 * * 2-6', { clockTz: 'UTC', timeZone: TZ, now: NOW })).toBe('Weekdays at 9:00 PM (your time) / 02:00 UTC')
  })

  it('uses the server\'s next fire time, so a summer date says the summer offset', () => {
    expect(describeCronLocal('0 14 * * *', { clockTz: 'UTC', nextFireAt: '2027-07-01T14:00:00Z', timeZone: TZ, now: NOW }))
      .toBe('Every day at 10:00 AM (your time) / 14:00 UTC')
  })

  it('a cron on a non-UTC routine clock still converts', () => {
    expect(describeCronLocal('0 9 * * *', { clockTz: 'America/New_York', timeZone: 'Europe/London', now: NOW }))
      .toBe('Every day at 2:00 PM (your time) / 14:00 UTC')
  })

  it('no fixed time of day reads as is; a month day that would cross months keeps the clock\'s day', () => {
    expect(describeCronLocal('7 * * * *', { clockTz: 'UTC', timeZone: TZ, now: NOW })).toBe('Every hour at :07')
    expect(describeCronLocal('0 3 1 * *', { clockTz: 'UTC', timeZone: TZ, now: NOW })).toContain('10:00 PM the day before, your time')
    expect(describeCronLocal(null)).toBe('No schedule')
  })
})

describe('localScheduleToClock', () => {
  it('9:00 AM daily in New York is 14:00 on a UTC routine clock', () => {
    expect(localScheduleToClock({ cadence: 'daily', hour: 9, minute: 0, dayOfWeek: 1, dayOfMonth: 1 }, 'UTC', { timeZone: TZ, now: NOW }))
      .toEqual({ hour: 14, minute: 0, dayOfWeek: 1, dayOfMonth: 1 })
  })

  it('an evening local time moves the day forward on the clock (weekly, monthly, weekdays)', () => {
    expect(localScheduleToClock({ cadence: 'weekly', hour: 21, minute: 30, dayOfWeek: 6, dayOfMonth: 1 }, 'UTC', { timeZone: TZ, now: NOW }))
      .toEqual({ hour: 2, minute: 30, dayOfWeek: 0, dayOfMonth: 2 })
    expect(localScheduleToClock({ cadence: 'weekdays', hour: 21, minute: 0, dayOfWeek: 1, dayOfMonth: 1 }, 'UTC', { timeZone: TZ, now: NOW }))
      .toMatchObject({ hour: 2, daysOfWeek: [2, 3, 4, 5, 6] })
  })

  it('round-trips through describeCronLocal to the time the person picked', () => {
    const c = localScheduleToClock({ cadence: 'weekdays', hour: 21, minute: 0, dayOfWeek: 1, dayOfMonth: 1 }, 'UTC', { timeZone: TZ, now: NOW })
    expect(describeCronLocal(`${c.minute} ${c.hour} * * ${c.daysOfWeek!.join(',')}`, { clockTz: 'UTC', timeZone: TZ, now: NOW }))
      .toBe('Weekdays at 9:00 PM (your time) / 02:00 UTC')
  })
})
