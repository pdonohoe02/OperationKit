import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 902607 (client issue #15): before a start is refused because every Claude
// seat is benched, the scheduler re-tests the soonest-reset seat, at most once
// per seat per 15 minutes. Real account-router state in a temp dir; the probe
// is mocked (no `claude` process runs).

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-seat-recheck-'))
process.env.CC_ACCOUNT_ROUTER_STATE_FILE = path.join(TMP, 'state.json')
process.env.CC_RATE_LIMIT_LOG = path.join(TMP, 'rate-limit.jsonl')
process.env.CC_SEAT_HOME_ROOT = path.join(TMP, 'seats')
process.env.CC_LEGACY_CODEX_HOME = path.join(TMP, 'no-legacy-codex')
process.env.GROK_HOME_DIR = path.join(TMP, 'no-legacy-grok')

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
vi.spyOn(console, 'log').mockImplementation(() => {})

const router = await import('./account-router.js')
const { checkSlot } = await import('./account-health-check.js')
const recheck = await import('./seat-bench-recheck.js')
import type { ProbeResult } from './account-probe.js'

const SERVED: ProbeResult = { ok: true, rateLimited: false, authFailure: false, output: 'CLAUDE-OK' }
const LIMITED: ProbeResult = { ok: false, rateLimited: true, authFailure: false, output: "You've hit your usage limit" }

let probeResult: ProbeResult = SERVED
const probe = vi.fn(async () => probeResult)
const check = (id: string) => checkSlot(id, probe, () => true)

const H = 3600_000
let soon: string
let later: string

beforeEach(() => {
  recheck.resetAutoRecheckThrottle()
  probe.mockClear()
  probeResult = SERVED
  for (const s of [...router.listSeatRecords()]) router.removeSeat(s.id)
  const a = router.addAccountSlot({ label: 'A' })
  const b = router.addAccountSlot({ label: 'B' })
  soon = a.id
  later = b.id
  router.recordRateLimit(soon, new Date(Date.now() + 1 * H), 'usage limit')
  router.recordRateLimit(later, new Date(Date.now() + 3 * H), 'usage limit')
})

const benched = (id: string) => !!router.getAccountById(id)?.rateLimitResetsAt

describe('recheckSoonestBenchedSeat', () => {
  it('probes only the soonest-reset seat and clears its bench when the probe is served', async () => {
    const r = await recheck.recheckSoonestBenchedSeat({ check })
    expect(r).toMatchObject({ attempted: true, seatId: soon, outcome: 'healthy', cleared: true })
    expect(probe).toHaveBeenCalledTimes(1)
    expect(benched(soon)).toBe(false)
    expect(benched(later)).toBe(true)
  })

  it('keeps the bench on a real limit', async () => {
    probeResult = LIMITED
    const r = await recheck.recheckSoonestBenchedSeat({ check })
    expect(r).toMatchObject({ attempted: true, seatId: soon, outcome: 'rate_limited', cleared: false })
    expect(benched(soon)).toBe(true)
  })

  it('runs at most once per seat per 15 minutes', async () => {
    probeResult = LIMITED
    const t0 = Date.now()
    await recheck.recheckSoonestBenchedSeat({ check, now: t0 })
    const again = await recheck.recheckSoonestBenchedSeat({ check, now: t0 + 14 * 60_000 })
    expect(again).toMatchObject({ attempted: false, skipped: 'throttled', seatId: soon })
    expect(probe).toHaveBeenCalledTimes(1)
    const after = await recheck.recheckSoonestBenchedSeat({ check, now: t0 + 15 * 60_000 + 1 })
    expect(after.attempted).toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('does nothing while a seat is available', async () => {
    const r = await recheck.recheckSoonestBenchedSeat({
      check,
      pool: () => ({ total: 2, available: 1, limited: 1, signedOut: 0, earliestReset: null }),
    })
    expect(r).toMatchObject({ attempted: false, skipped: 'seat_available' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('does not probe a seat resting after an empty reply (not a usage-limit bench)', async () => {
    router.forceClearRateLimit(soon)
    router.forceClearRateLimit(later)
    router.recordEmptyTurn(soon, '')
    const r = await recheck.recheckSoonestBenchedSeat({ check })
    expect(r).toMatchObject({ attempted: false, skipped: 'no_limit_bench' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('an inconclusive or throwing probe leaves the bench alone', async () => {
    const r = await recheck.recheckSoonestBenchedSeat({ check: async () => { throw new Error('boom') } })
    expect(r).toMatchObject({ attempted: true, outcome: 'inconclusive', cleared: false })
    expect(benched(soon)).toBe(true)
  })
})

describe('allClaudeSeatsDownMessage', () => {
  it('names the earliest reset and points to Check now', () => {
    const msg = recheck.allClaudeSeatsDownMessage(42, '2026-12-07T18:30:00.000Z')
    expect(msg).toMatch(/^All Claude seats are unavailable\./)
    expect(msg).toContain('2026-12-07 18:30:00 UTC')
    expect(msg).toContain('Check now')
    expect(msg).toContain('Objective 42 queued for auto-retry')
  })
  it('reads fine with no reset time', () => {
    expect(recheck.allClaudeSeatsDownMessage(1, null)).not.toContain('earliest')
  })
})
