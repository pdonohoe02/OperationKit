/**
 * Settings → Notifications admin API (obj 902604, client issue #7). Mounted under
 * /api/admin, so the admin.ts facade applies requireAuth + requireAdmin.
 *
 *   GET  /notifications                  phone-alert status: Telegram (configured or not,
 *                                        the source by NAME only) + the needs_agent webhook
 *   POST /notifications/telegram/test    send one test alert to the configured chat
 *
 * Never returns or logs a token, a chat id or a file path.
 */
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { sendTelegramDetailed } from '../services/notifier.js'
import { telegramStatus } from '../services/telegram-config.js'
import { logActivity } from '../services/activity-log.js'

const router = Router()

function needsAgentWebhookCount(): number {
  try {
    const row = getDb()
      .prepare("SELECT COUNT(*) AS n FROM agent_key_webhooks WHERE enabled = 1 AND events LIKE '%needs_agent%'")
      .get() as { n: number } | undefined
    return row?.n ?? 0
  } catch {
    return 0
  }
}

router.get('/notifications', (_req, res) => {
  res.json({
    telegram: telegramStatus(),
    needs_agent_webhook: { enabled_count: needsAgentWebhookCount() },
  })
})

const testLimiter = rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: true, legacyHeaders: false })

router.post('/notifications/telegram/test', testLimiter, async (req: AuthRequest, res) => {
  const status = telegramStatus()
  if (!status.configured) {
    res.status(409).json({ ok: false, error: 'Telegram is not set up yet.', telegram: status })
    return
  }
  const who = req.user?.username ? ` by ${req.user.username}` : ''
  const result = await sendTelegramDetailed(`✅ Test alert from Settings → Notifications${who}. Phone alerts work.`)
  try {
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: result.ok ? 'Telegram test alert sent' : 'Telegram test alert failed',
      detail: result.ok ? null : (result.error ?? null),
      metadata: { kind: 'telegram_test_alert', ok: result.ok, source: result.source, actor: req.user?.username ?? null },
    })
  } catch { /* best-effort */ }
  res.status(result.ok ? 200 : 502).json({ ok: result.ok, source: result.source, error: result.error ?? null })
})

export default router
