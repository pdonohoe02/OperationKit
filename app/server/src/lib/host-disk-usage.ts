/**
 * What is using the server disk (obj 902829, L-33).
 *
 * The app runs in a container: it sees its own data, the app home and /tmp, but
 * NOT the install's backups folder or Docker's images. On 2026-12-10 the disk hit
 * 100% and the refusal only said "disk is full", so nobody could tell what to
 * remove. The host deploy watcher (install/loop-deploy-watch.sh, root, every
 * minute) now writes a small report into the app's data folder at most every 15
 * minutes (install/lib.sh `ok_disk_report_write`):
 *
 *   <data>/delivery-loop/host-disk.json
 *   {"v":1,"at":"<UTC>","free_bytes":N,"total_bytes":N,"items":[{"name":"…","bytes":N}]}
 *
 * This module only READS it, strictly: names and sizes, nothing else. A missing,
 * stale or off-shape file gives no hint (the refusal reads as before); nothing
 * here can throw into a request.
 */
import fs from 'fs'
import path from 'path'

/** A report older than this says nothing about the disk now. */
export const HOST_DISK_REPORT_FRESH_MS = 6 * 60 * 60 * 1000
const MAX_ITEMS = 12
const MAX_FILE_BYTES = 64 * 1024
/** Folder labels and paths the host writes: letters, digits, spaces and plain path punctuation. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.,:()/-]{0,159}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

export interface HostDiskItem { name: string; bytes: number }
export interface HostDiskReport { at: string; freeBytes: number; totalBytes: number; items: HostDiskItem[] }

const isBytes = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/** Parse the host report strictly: anything off-shape is dropped, never echoed. Null when unusable or stale. */
export function parseHostDiskReport(text: string, now: number = Date.now()): HostDiskReport | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || j.v !== 1 || typeof j.at !== 'string' || !ISO_RE.test(j.at)) return null
  const atMs = Date.parse(j.at)
  if (!Number.isFinite(atMs) || now - atMs > HOST_DISK_REPORT_FRESH_MS || atMs - now > HOST_DISK_REPORT_FRESH_MS) return null
  if (!isBytes(j.free_bytes) || !isBytes(j.total_bytes) || !Array.isArray(j.items)) return null
  const items: HostDiskItem[] = []
  for (const raw of j.items.slice(0, MAX_ITEMS)) {
    const it = raw as Record<string, unknown> | null
    if (!it || typeof it !== 'object' || typeof it.name !== 'string' || !NAME_RE.test(it.name) || it.name.includes('..')) continue
    if (!isBytes(it.bytes) || it.bytes <= 0) continue
    items.push({ name: it.name, bytes: it.bytes })
  }
  items.sort((a, b) => b.bytes - a.bytes)
  return { at: j.at, freeBytes: j.free_bytes, totalBytes: j.total_bytes, items }
}

export function hostDiskReportPath(dataDir: string): string {
  return path.join(dataDir, 'delivery-loop', 'host-disk.json')
}

/** Read the host report; null when it is not there (no host watcher), too big, stale or off-shape. */
export function readHostDiskReport(dataDir: string, now: number = Date.now()): HostDiskReport | null {
  try {
    const f = hostDiskReportPath(dataDir)
    const st = fs.lstatSync(f)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
    return parseHostDiskReport(fs.readFileSync(f, 'utf8'), now)
  } catch {
    return null
  }
}

export function formatBytes(n: number): string {
  const gib = n / (1024 * 1024 * 1024)
  return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.round(n / (1024 * 1024))} MiB`
}

/** Card worktrees under /tmp (a directory listing, no sizes: cheap). Null when /tmp cannot be read. */
export function countCardWorktrees(tmpDir: string = '/tmp'): number | null {
  try {
    return fs.readdirSync(tmpDir).filter(n => /^cc-worktree-\d+$/.test(n)).length
  } catch {
    return null
  }
}

/**
 * One short line for a "disk is full" message: the biggest folders the host
 * reported, and how many card worktrees are on disk. Empty when nothing is known.
 */
export function diskUsageHint(report: HostDiskReport | null, worktrees: number | null, max = 3): string {
  const parts: string[] = []
  if (report && report.items.length > 0) {
    parts.push(`Biggest on the server: ${report.items.slice(0, max).map(i => `${i.name}: ${formatBytes(i.bytes)}`).join('; ')}.`)
  }
  if (worktrees != null && worktrees > 0) {
    parts.push(`${worktrees} card worktree${worktrees === 1 ? '' : 's'} in /tmp (finished cards' worktrees are removed automatically once they are clean and pushed).`)
  }
  return parts.join(' ')
}

/** The app's data folder: where the host watcher writes (same rule as dev-ops/host-exec.ts). */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CC_DEV_OPS_DATA_DIR) return env.CC_DEV_OPS_DATA_DIR.replace(/\/+$/, '')
  return env.DB_PATH ? path.dirname(path.resolve(env.DB_PATH)) : '/app/data'
}

/** Best-effort hint from the live files. Never throws. */
export function readDiskUsageHint(dataDir: string = defaultDataDir(), now: number = Date.now()): string {
  try {
    return diskUsageHint(readHostDiskReport(dataDir, now), countCardWorktrees())
  } catch {
    return ''
  }
}
