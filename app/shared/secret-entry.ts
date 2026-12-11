/**
 * obj 902617 — secure credential entry in chat: the ONE shape of a
 * `request_secret` call, shared by the chat bot tool, the card worker's
 * request-secret route and the masked form both chats render.
 *
 * A request names WHERE a value goes (an UPPER_SNAKE store name), never the
 * value. `token` = one masked field saved as NAME. `login` = a small form;
 * each field is saved as its own secret `NAME_<FIELD>` (NAME_USERNAME,
 * NAME_PASSWORD, …) so a session reads `$NAME_PASSWORD` the same way it reads
 * any other secret. Nothing here ever holds a value.
 */

export type SecretEntryKind = 'token' | 'login'
export const SECRET_ENTRY_KINDS: SecretEntryKind[] = ['token', 'login']

export interface SecretEntryField {
  /** UPPER_SNAKE suffix: the field is stored as `<NAME>_<key>`. */
  key: string
  /** What the person sees above the field. */
  label: string
  /** Masked with a show/hide eye. A non-sensitive field (a URL, a username) is plain text. */
  sensitive: boolean
  /** The form saves without it. */
  optional: boolean
}

/** What a login form asks for when the caller gives no fields of its own. */
export const DEFAULT_LOGIN_FIELDS: SecretEntryField[] = [
  { key: 'URL', label: 'Site or login URL', sensitive: false, optional: true },
  { key: 'USERNAME', label: 'Username or email', sensitive: false, optional: false },
  { key: 'PASSWORD', label: 'Password', sensitive: true, optional: false },
  { key: 'TOTP', label: 'TOTP seed (2FA), if any', sensitive: true, optional: true },
  { key: 'NOTES', label: 'Notes', sensitive: true, optional: true },
]

export const SECRET_ENTRY_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const FIELD_KEY_RE = /^[A-Z][A-Z0-9_]{0,23}$/
export const SECRET_ENTRY_LABEL_MAX = 80
export const SECRET_ENTRY_DESCRIPTION_MAX = 300
export const SECRET_ENTRY_MAX_FIELDS = 6
/** A pasted value larger than this is not a credential (same cap as the card fill route). */
export const SECRET_ENTRY_VALUE_MAX = 16 * 1024

/** A field name a person might send ("api key", "Password") → its UPPER_SNAKE key. */
export function toFieldKey(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^[_0-9]+/, '').replace(/_+$/, '').slice(0, 24)
}

/** Words that mark a field as a secret even when the caller forgot `sensitive`. */
const SENSITIVE_WORD = /(PASS|SECRET|TOKEN|KEY|TOTP|OTP|SEED|PIN|NOTES|PRIVATE|CREDENTIAL)/

export interface NormalizedSecretEntry {
  name: string
  label: string
  description: string
  kind: SecretEntryKind
  fields: SecretEntryField[]
}

/**
 * Validate a request_secret call. Pure: the chat tool and the worker route both
 * use it, so the two can never disagree about what a valid request is.
 */
export function normalizeSecretEntry(raw: Record<string, unknown>): NormalizedSecretEntry | { error: string } {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!SECRET_ENTRY_NAME_RE.test(name)) return { error: 'name must be UPPER_SNAKE_CASE, 2-64 characters (e.g. APIFY_API_TOKEN)' }
  const kind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'token' : raw.kind
  if (kind !== 'token' && kind !== 'login') return { error: 'kind must be "token" or "login"' }
  const label = (typeof raw.label === 'string' ? raw.label.trim() : '').slice(0, SECRET_ENTRY_LABEL_MAX) || name
  const description = (typeof raw.description === 'string' ? raw.description.trim() : typeof raw.reason === 'string' ? raw.reason.trim() : '')
    .slice(0, SECRET_ENTRY_DESCRIPTION_MAX)
  if (kind === 'token') {
    if (raw.fields !== undefined && raw.fields !== null && !(Array.isArray(raw.fields) && raw.fields.length === 0)) {
      return { error: 'fields are only for kind "login"; a token is one masked field' }
    }
    return { name, label, description, kind, fields: [{ key: '', label: 'Value', sensitive: true, optional: false }] }
  }
  if (raw.fields === undefined || raw.fields === null) return { name, label, description, kind, fields: DEFAULT_LOGIN_FIELDS.map(f => ({ ...f })) }
  if (!Array.isArray(raw.fields) || raw.fields.length === 0) return { error: 'fields must be a non-empty list' }
  if (raw.fields.length > SECRET_ENTRY_MAX_FIELDS) return { error: `at most ${SECRET_ENTRY_MAX_FIELDS} fields` }
  const fields: SecretEntryField[] = []
  for (const f of raw.fields) {
    // A bare string is a field label ("username", "password").
    const obj: Record<string, unknown> = typeof f === 'string' ? { label: f } : f && typeof f === 'object' ? (f as Record<string, unknown>) : {}
    const label = (typeof obj.label === 'string' ? obj.label.trim() : '').slice(0, SECRET_ENTRY_LABEL_MAX)
    const key = toFieldKey(typeof obj.key === 'string' && obj.key.trim() ? obj.key : label)
    if (!FIELD_KEY_RE.test(key)) return { error: `field "${String(obj.key ?? label).slice(0, 40)}" needs a key or label made of letters, digits or spaces` }
    if (fields.some(x => x.key === key)) return { error: `field ${key} is listed twice` }
    if (`${name}_${key}`.length > 64) return { error: `${name}_${key} is longer than 64 characters; use a shorter name` }
    const sensitive = typeof obj.sensitive === 'boolean' ? obj.sensitive : SENSITIVE_WORD.test(key)
    fields.push({ key, label: label || key.replace(/_/g, ' ').toLowerCase(), sensitive, optional: obj.optional === true })
  }
  if (!fields.some(f => f.sensitive)) return { error: 'a login needs at least one masked field (e.g. a password)' }
  return { name, label, description, kind, fields }
}

/** The store name one field is saved under. A token's single field is NAME itself. */
export function secretEntryStoreName(name: string, kind: SecretEntryKind, fieldKey: string): string {
  return kind === 'token' || !fieldKey ? name : `${name}_${fieldKey}`
}

/** Every store name a request can write. */
export function secretEntryStoreNames(e: Pick<NormalizedSecretEntry, 'name' | 'kind' | 'fields'>): string[] {
  return e.fields.map(f => secretEntryStoreName(e.name, e.kind, f.key))
}

/**
 * The masked tail the "Saved" card shows: `••••` + the last 4 characters, and
 * only for a value long enough (16+) that 4 characters give nothing useful
 * away. A shorter value shows dots only.
 */
export function maskedTail(value: string): string {
  const v = value.trim()
  return v.length >= 16 ? `••••${v.slice(-4)}` : '••••'
}

export type ChatSecretRequestStatus = 'pending' | 'saved' | 'cancelled' | 'removed'

/** A bot chat's secret request as the browser sees it. Never a value. */
export interface ChatSecretRequestView {
  id: number
  agent_slug: string
  workspace: string
  name: string
  label: string
  description: string
  kind: SecretEntryKind
  fields: SecretEntryField[]
  status: ChatSecretRequestStatus
  /** Store names this request writes. */
  store_names: string[]
  /** Store names that already hold a value at this request's scope (→ the form says Replace). */
  existing: string[]
  /** Set once saved: the masked tail of a token (`••••abcd`) — never more. */
  tail: string | null
  /** Where it was saved, e.g. "workspace:operationkit". */
  saved_scope: string | null
  /** 'pasted' = the server offered it after redacting a key-like value from a message. */
  origin: 'bot' | 'pasted'
  created_at: string
  resolved_at: string | null
}
