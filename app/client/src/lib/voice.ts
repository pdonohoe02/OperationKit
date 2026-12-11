/* Dictation and spoken replies in the bot chat (obj 901870).

   Both use what the browser already has, so there is no new vendor, key or
   cost:
   - Dictation: the Web Speech API's SpeechRecognition (Chrome / Edge on
     desktop and Android, Safari 14.5+ on macOS and iOS as
     webkitSpeechRecognition). Firefox has none: the mic button is hidden there,
     and the phone keyboard's own mic key still works in every browser.
   - Spoken replies: speechSynthesis (every current browser; voices are the
     device's own).

   Chrome sends the audio to Google's speech service to transcribe it, Safari to
   Apple's (or on device). That is the browser's own service; nothing goes to
   this server until the person presses Send.

   This file is pure (no React) so the rules can be tested in jsdom. */

/** The slice of SpeechRecognition the chat uses. */
export interface RecognitionResultLike {
  isFinal: boolean
  0: { transcript: string }
}
export interface RecognitionEventLike {
  resultIndex: number
  results: ArrayLike<RecognitionResultLike>
}
export interface RecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: RecognitionEventLike) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
export type RecognitionCtor = new () => RecognitionLike

type SpeechWindow = { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }

/**
 * Mobile / foldable / touch viewports where in-app Web Speech dictation is
 * hidden (obj 902702). Phones and foldables (including iPhone Duo unfolded,
 * 669×867 and 951×585) match either a coarse primary pointer or a width below
 * desktop (1024px); desktop browsers (≥ 1024px with a fine pointer) keep the
 * mic button unchanged.
 */
export const MOBILE_DICTATION_HIDDEN_QUERY = '(pointer: coarse), (max-width: 1023px)'

/** True when this browser/viewport should hide the in-app mic button. */
export function isMobileDictationHidden(
  win: unknown = typeof window === 'undefined' ? undefined : window,
): boolean {
  if (!win || typeof win !== 'object') return false
  const mm = (win as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia
  if (typeof mm !== 'function') return false
  return mm.call(win, MOBILE_DICTATION_HIDDEN_QUERY).matches
}

/** The browser's speech recognition constructor, or null when it has none. */
export function recognitionCtor(win: unknown = typeof window === 'undefined' ? undefined : window): RecognitionCtor | null {
  if (!win || typeof win !== 'object') return null
  const w = win as SpeechWindow
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** Does this browser read text aloud? */
export function canSpeak(win: unknown = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win || typeof win !== 'object') return false
  const w = win as { speechSynthesis?: unknown; SpeechSynthesisUtterance?: unknown }
  return !!w.speechSynthesis && typeof w.SpeechSynthesisUtterance === 'function'
}

/**
 * Put dictated words into the box after what is already there: one space
 * between, none at the start, nothing doubled. The first letter is capitalised
 * when it starts the message or follows a sentence end.
 */
export function appendDictation(current: string, chunk: string): string {
  const words = chunk.replace(/\s+/g, ' ').trim()
  if (!words) return current
  const startsSentence = !current.trim() || /[.!?]\s*$/.test(current)
  const said = startsSentence ? words.charAt(0).toUpperCase() + words.slice(1) : words
  if (!current) return said
  return /\s$/.test(current) ? current + said : `${current} ${said}`
}

/** Split one recognition event into the finished words and the words still being heard. */
export function readRecognition(e: RecognitionEventLike): { final: string; interim: string } {
  let final = ''
  let interim = ''
  for (let i = e.resultIndex; i < e.results.length; i++) {
    const r = e.results[i]
    const t = r?.[0]?.transcript ?? ''
    if (r.isFinal) final += t
    else interim += t
  }
  return { final: final.trim(), interim: interim.trim() }
}

/**
 * Does this site's own Permissions-Policy header block the microphone for this
 * page? true = our fault (the browser refuses without ever asking the person),
 * false = the policy allows it, null = this browser cannot tell (Safari and
 * Firefox have no policy API).
 */
export function micBlockedByPolicy(doc: unknown = typeof document === 'undefined' ? undefined : document): boolean | null {
  if (!doc || typeof doc !== 'object') return null
  const d = doc as { permissionsPolicy?: { allowsFeature?: (f: string) => boolean }; featurePolicy?: { allowsFeature?: (f: string) => boolean } }
  const policy = d.permissionsPolicy ?? d.featurePolicy
  if (!policy || typeof policy.allowsFeature !== 'function') return null
  try {
    return !policy.allowsFeature('microphone')
  } catch {
    return null
  }
}

export const MIC_POLICY_BLOCKED_MESSAGE =
  'This site is set up to block the microphone, so your browser cannot ask you for it. That is a fault on our side, not your browser settings: tell your admin the site needs an update.'
export const MIC_DENIED_MESSAGE =
  'The microphone is not allowed for this site. Click the site settings icon at the left of the address bar and set Microphone to Allow, then tap the mic again. On a Mac, also check System Settings → Privacy & Security → Microphone and switch it on for your browser.'
export const MIC_NOT_FOUND_MESSAGE = 'No microphone was found. Plug one in or pick one in your computer\'s sound settings, then tap the mic again.'
export const SPEECH_SERVICE_OFF_MESSAGE =
  'Your browser\'s speech service is not available. On an iPhone or Mac turn on Siri and Dictation in Settings; otherwise try another browser, or use the mic key on your keyboard.'
export const SPEECH_SERVICE_UNREACHABLE_MESSAGE =
  'Your browser could not reach its speech service. Dictation needs a connection: check it and tap the mic again.'

/**
 * The line the person reads when dictation stops on an error. null = nothing
 * to say (they pressed stop, or the browser ended a silent session).
 *
 * `not-allowed` has two very different causes (obj 902645): the site's own
 * Permissions-Policy blocks the mic (our bug; never send the person to their
 * browser settings), or the person / the browser / the operating system denied
 * it (say where to allow it). `policyBlocked` tells them apart.
 */
export function dictationErrorMessage(code: string, opts: { policyBlocked?: boolean | null } = {}): string | null {
  switch (code) {
    case 'aborted':
    case 'no-speech':
      return null
    case 'not-allowed':
      return opts.policyBlocked ? MIC_POLICY_BLOCKED_MESSAGE : MIC_DENIED_MESSAGE
    case 'service-not-allowed':
      // Chrome also answers service-not-allowed when the page's policy blocks the mic.
      return opts.policyBlocked ? MIC_POLICY_BLOCKED_MESSAGE : SPEECH_SERVICE_OFF_MESSAGE
    case 'audio-capture':
      return MIC_NOT_FOUND_MESSAGE
    case 'network':
      return SPEECH_SERVICE_UNREACHABLE_MESSAGE
    case 'language-not-supported':
      return 'Dictation does not support your language in this browser.'
    default:
      return 'Dictation stopped. Tap the mic to try again.'
  }
}

/** Longest reply read aloud; the rest stays on screen. */
export const SPEAK_MAX_CHARS = 1200

/**
 * A bot reply as something worth hearing: no code, no link addresses, no
 * markdown symbols. Long replies are cut at a sentence end with a short note.
 */
export function speakableText(markdown: string, max = SPEAK_MAX_CHARS): string {
  let t = String(markdown ?? '')
  t = t.replace(/```[\s\S]*?```/g, ' (code on screen) ')
  t = t.replace(/`([^`]+)`/g, '$1')
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, 'a link')
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  t = t.replace(/^\s*>\s?/gm, '')
  t = t.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
  t = t.replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
  t = t.replace(/\|/g, ', ')
  // Bold, italic and strike-through markers. Not `_`: it would eat snake_case names.
  t = t.replace(/(\*\*|\*|~~)(\S[^]*?\S|\S)\1/g, '$2')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return `${(end > max / 2 ? cut.slice(0, end + 1) : cut).trim()} The rest is on screen.`
}

export interface SpeakableMessage {
  id: number
  role: string
  content: string
  meta?: { kind?: string } | null
}

/**
 * The reply to read aloud now: the newest bot answer newer than `afterId`, or
 * null. Only the newest, so a reply that lands after a long wait is read once
 * and an old backlog is never read.
 */
export function replyToSpeak(messages: readonly SpeakableMessage[], afterId: number): SpeakableMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.id <= afterId) return null
    if (m.role === 'assistant' && m.content.trim()) return m
  }
  return null
}
