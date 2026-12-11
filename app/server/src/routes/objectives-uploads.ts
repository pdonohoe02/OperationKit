/**
 * Objective file uploads — extracted from objectives.ts (behavior frozen).
 * Registered on the same /api/objectives router. Upload dir and limits unchanged.
 */
import multer from 'multer'
import path from 'path'
import fs from 'fs'
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { type AuthRequest } from '../middleware/auth.js'
import type { Objective } from '@operationkit/shared'
import { requireOwnership } from '../services/objectives-helpers.js'
import { UPLOAD_DIR } from '../services/jail-uploads.js'

// Upload storage — files go to /app/data/uploads/<objectiveId>/ (UPLOAD_DIR is
// shared with jail-uploads.ts, which stages these files into sandboxed sessions).
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = path.join(UPLOAD_DIR, String(req.params.id))
      fs.mkdirSync(dir, { recursive: true })
      cb(null, dir)
    },
    filename: (_req, file, cb) => {
      // Preserve original name, prefix with timestamp to avoid collisions
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')
      cb(null, `${Date.now()}-${safeName}`)
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
})

export function registerObjectiveUploadRoutes(router: Router): void {
// POST /api/objectives/:id/upload — upload files for use in session prompts
// Phase 5: must be the owner (admin bypasses). Files become part of the session
// prompt — uploading to someone else's objective is a prompt-injection vector.
router.post('/:id/upload', (req: AuthRequest, res, next) => {
  const db = getDb()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(req.params.id) as Objective | undefined
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const ownershipError = requireOwnership(req, objective)
  if (ownershipError) {
    res.status(403).json({ error: ownershipError })
    return
  }
  next()
}, upload.array('files', 10), (req, res) => {
  // multer.array() always sets an array, but req.files is typed (and modelled by
  // CodeQL #442) as array-or-object. Narrow it, so a non-array can never reach
  // .length / .map below (obj 900838).
  const files: Express.Multer.File[] = Array.isArray(req.files) ? req.files : []
  if (files.length === 0) {
    res.status(400).json({ error: 'No files uploaded' })
    return
  }
  const uploaded = files.map(f => ({
    originalName: f.originalname,
    path: f.path,
    size: f.size,
    mimetype: f.mimetype,
  }))
  console.log(`[upload] ${files.length} file(s) uploaded for objective ${req.params.id}`)
  res.json({ files: uploaded })
})

// GET /api/objectives/:id/uploads — list uploaded files
router.get('/:id/uploads', (req: AuthRequest, res) => {
  const id = String(req.params.id)
  const db = getDb()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const ownershipError = requireOwnership(req, objective)
  if (ownershipError) {
    res.status(403).json({ error: ownershipError })
    return
  }
  const dir = path.join(UPLOAD_DIR, id)
  if (!fs.existsSync(dir)) {
    res.json({ files: [] })
    return
  }
  const files = fs.readdirSync(dir).map(name => {
    const fullPath = path.join(dir, name)
    const stat = fs.statSync(fullPath)
    return { name, path: fullPath, size: stat.size }
  })
  res.json({ files })
})

const UPLOAD_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
}

// GET /api/objectives/:id/uploads/:name — serve one uploaded file (owner-checked, sandboxed CSP)
router.get('/:id/uploads/:name', (req: AuthRequest, res) => {
  const id = String(req.params.id)
  const rawName = String(req.params.name ?? '')
  if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('/') || rawName.includes('\\') || rawName.includes('\0')) {
    res.status(400).json({ error: 'Invalid filename' })
    return
  }
  const db = getDb()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const ownershipError = requireOwnership(req, objective)
  if (ownershipError) {
    res.status(403).json({ error: ownershipError })
    return
  }
  const baseDir = path.resolve(path.join(UPLOAD_DIR, id))
  const target = path.resolve(baseDir, rawName)
  if (!target.startsWith(`${baseDir}${path.sep}`)) {
    res.status(400).json({ error: 'Invalid filename' })
    return
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).json({ error: 'File not found' })
    return
  }
  const ext = path.extname(rawName).toLowerCase()
  const contentType = UPLOAD_MIME_BY_EXT[ext] ?? 'application/octet-stream'
  const isImage = contentType.startsWith('image/')
  const forceDownload = req.query.download === '1' || req.query.download === 'true'
  const safeDisp = rawName.replace(/["\r\n]/g, '')
  const disposition = forceDownload || !isImage ? 'attachment' : 'inline'
  const bytes = fs.readFileSync(target)
  res.set({
    'Content-Type': contentType,
    'Content-Length': String(bytes.length),
    'Content-Disposition': `${disposition}; filename="${safeDisp}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=300',
  })
  res.end(bytes)
})

}
