/**
 * Admin API facade (`/api/admin`).
 *
 * Split: accounts in admin-accounts.ts, ops in admin-ops.ts, jobs/assistant/strategy
 * in admin-jobs.ts. Users and workspaces already live in admin-users.ts /
 * admin-workspaces.ts (mounted separately). This file applies auth and composes
 * the remaining route groups. Paths are unchanged.
 */
import { Router } from 'express'
import { requireAuth, requireAdmin } from '../middleware/auth.js'
import accountsRouter from './admin-accounts.js'
import seatsRouter from './admin-seats.js'
import emailRouter from './admin-email.js'
import notificationsRouter from './admin-notifications.js'
import cardBrowserRouter from './admin-card-browser.js'
import opsRouter from './admin-ops.js'
import jobsRouter from './admin-jobs.js'
import automationsRouter from './admin-automations.js'
import queueAutostartRouter from './admin-queue-autostart.js'
import deployStatusRouter from './admin-deploy-status.js'
import chatDeployRouter from './admin-chat-deploy.js'
import fullAutoRouter from './admin-full-auto.js'
import deliveryLoopRouter from './admin-delivery-loop.js'
import kbSearchRouter from './admin-kb-search.js'

const router = Router()

// All admin routes require auth + admin
router.use(requireAuth, requireAdmin)
router.use(accountsRouter)
router.use(seatsRouter)
router.use(emailRouter)  // /api/admin/email, /setup-status (obj 900497)
router.use(notificationsRouter)  // /api/admin/notifications, phone alerts + test (obj 902604)
router.use(cardBrowserRouter)  // /api/admin/card-browser, Settings → Browser status + smoke test (obj 902618)
router.use(opsRouter)
router.use(jobsRouter)
router.use(automationsRouter)  // /api/admin/automations + folders, Workflows page (obj 902559)
router.use(queueAutostartRouter)  // /api/admin/queue-autostart (obj 900625)
router.use(deployStatusRouter)  // /api/admin/deploy-status, read-only (obj 901389)
router.use(chatDeployRouter)  // /api/admin/chat-deploy, owner switch + last chat deploy (obj 901393)
router.use(fullAutoRouter)  // /api/admin/full-auto, per-workspace Full Auto switch (obj 901865)
router.use(deliveryLoopRouter)  // /api/admin/delivery-loop, the delivery loop switch (obj 902598)
router.use(kbSearchRouter)  // /api/admin/kb-search (obj 900816)

export default router
