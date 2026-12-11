/**
 * Settings → Browser admin API (obj 902618). Mounted under /api/admin, so the
 * admin.ts facade applies requireAuth + requireAdmin.
 *
 *   GET  /card-browser          is the card browser configured, running (a cheap
 *                               MCP handshake, no browser launched), and the last
 *                               smoke test (time, page, title or error)
 *   POST /card-browser/check    run the smoke test now: open a page in the
 *                               card-browser container and read its title
 *
 * Returns no secret: endpoint URLs are internal compose names, the smoke page is
 * this install's own app.
 */
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { cardBrowserStatus, runCardBrowserSmoke } from '../services/card-browser-health.js'

const router = Router()

router.get('/card-browser', async (_req, res) => {
  res.json(await cardBrowserStatus())
})

// A smoke test opens a real browser context: a few per minute is plenty.
const checkLimiter = rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: true, legacyHeaders: false })

router.post('/card-browser/check', checkLimiter, async (_req, res) => {
  const check = await runCardBrowserSmoke()
  res.status(check.ok ? 200 : 502).json({ check, status: await cardBrowserStatus() })
})

export default router
