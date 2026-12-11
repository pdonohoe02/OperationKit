/**
 * Host wiring for the read-only auto-close (obj 902832): how a session
 * transcript and a card's ARTIFACT.md are read on the real server. Transcripts
 * go through the jail path guard like every other host-side transcript read.
 */
import path from 'path'
import { TRANSCRIPT_DIR } from '../config.js'
import { jailEnabled } from './session-jail.js'
import { resolveSessionTranscript } from './session-tmux.js'
import { readTranscriptSync } from './jail-path-guard.js'
import { readMemoryFile } from './live-artifacts.js'
import type { ReadOnlyAutoCloseDeps } from './readonly-auto-close.js'

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const hostReadOnlyAutoCloseDeps: ReadOnlyAutoCloseDeps = {
  readTranscript(sessionId) {
    if (!SESSION_ID_RE.test(sessionId)) return null
    const canonical = path.join(TRANSCRIPT_DIR, `${sessionId}.jsonl`)
    const file = jailEnabled() ? resolveSessionTranscript(canonical, sessionId) : canonical
    try {
      return readTranscriptSync(file, 'utf-8').split('\n')
    } catch {
      return null
    }
  },
  hasArtifact(objectiveId) {
    try {
      return readMemoryFile(objectiveId, 'ARTIFACT.md').content.trim().length > 0
    } catch {
      return false
    }
  },
}
