/**
 * Baseline HTTP security headers. Caddy sets the same values at the edge;
 * Express sets them too so localhost / preview / a mis-copied Caddyfile still
 * ship a respectable default.
 *
 * CSP is deliberately boring: this is a first-party SPA (hashed Vite scripts,
 * inline critical CSS in index.html, mermaid/xterm on the same origin).
 * 'unsafe-inline' on style-src is required for the app-shell skeleton and
 * React/Mantine style props. Scripts stay 'self' only.
 *
 * frame-src allows the design canvas to embed a live preview (Vercel etc.)
 * instead of proxying HTML. The design-frame proxy remains for older clients;
 * keep DESIGN_FRAME_CSP in sync with the `@design_frame` block in
 * config/caddy/Caddyfile.
 */
import type { Request, Response, NextFunction } from 'express'

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss: https:",
  "worker-src 'self' blob:",
  "frame-src 'self' https:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ')

export const DESIGN_FRAME_PATH = /^\/api\/objectives\/\d+\/design-frame$/

/** CSP for GET /api/objectives/:id/design-frame. Keep in sync with Caddyfile. */
export const DESIGN_FRAME_CSP = [
  "default-src 'self' https: data: blob:",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' https:",
  "img-src https: data: blob:",
  "font-src https: data:",
  "connect-src https:",
  "frame-ancestors 'self'",
  "base-uri https: 'self'",
  "object-src 'none'",
  // obj 900838: the proxied page is third-party HTML served from OUR origin.
  // `stripPreviewScripts` (CodeQL bad-tag-filter / multi-char-sanitization on
  // design-frame.ts) is a best-effort filter, not a boundary — an onerror=
  // attribute survives it. The sandbox gives the page an opaque origin: no
  // cookies, no same-origin /api calls, no parent DOM. postMessage to the
  // overlay bridge still works.
  "sandbox allow-scripts",
].join('; ')

/**
 * Permissions-Policy for the app's own pages (obj 902645). The microphone is
 * allowed for THIS origin only: the bot chat's dictation uses the browser's
 * speech recognition, and with `microphone=()` the browser refused it with
 * `not-allowed` and never showed a permission prompt. No third-party origin is
 * listed, so an embedded frame never gets the mic. Camera and geolocation stay
 * off. Keep in sync with the main `handle` block in config/caddy/Caddyfile.
 */
export const PERMISSIONS_POLICY = 'camera=(), microphone=(self), geolocation=()'

/**
 * The design-frame proxy serves third-party HTML from our origin, so it keeps
 * every feature off, the microphone included.
 */
export const DESIGN_FRAME_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()'

export function isDesignFramePath(pathname: string): boolean {
  return DESIGN_FRAME_PATH.test(pathname)
}

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (isDesignFramePath(req.path)) {
    res.setHeader('Permissions-Policy', DESIGN_FRAME_PERMISSIONS_POLICY)
    // Framed by this origin; X-Frame-Options DENY would blank the canvas.
    res.setHeader('Content-Security-Policy', DESIGN_FRAME_CSP)
  } else {
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY)
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  }
  next()
}
