/**
 * Decision options that need ACCESS to an outside service (obj 902654).
 *
 * WHY. On card #902643 the owner picked "A: Add Gmail read access, then re-run"
 * and the popup said "Once read access is on the card, I re-run the sweep".
 * Nothing told him where or how to add it. Now an option that means "grant X
 * access" or "connect X" is recognised here, the decision popup, the card and
 * the Needs access list show a Connect / Grant button for X, and the card
 * resumes by itself once the access is there.
 *
 * Two rules use this one classifier, so they cannot drift apart:
 *   1. showing: `optionAccessNeeds` names the service(s) an option needs, so the
 *      server can work out the button (connect, add permission, grant, ready);
 *   2. raising: an option that talks about access but names no service we can
 *      connect is refused (`accessWordingErrors`): a worker can never again
 *      write "once access is on the card" with no button to give it.
 *
 * Pure functions, no I/O. The service list maps words to the connector ids of
 * Settings → Connectors (server/src/connectors/defs).
 */
import type { DecisionOption } from './decision-briefing.js'

/** Google Workspace products a card reaches through the owner's Google connection. */
export const GOOGLE_ACCESS_AREAS = ['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', 'forms'] as const
export type GoogleAccessArea = (typeof GOOGLE_ACCESS_AREAS)[number]

export type AccessLevel = 'read' | 'write'

export interface AccessNeed {
  /** Connector id in Settings → Connectors (`google-workspace`, `slack`, …). */
  connector: string
  /** What the person reads on the button: "Gmail", "Google Sheets", "Slack". */
  label: string
  /** The Google product, for `google-workspace` only. */
  area?: GoogleAccessArea
  /** read unless the option asks to write, send, edit or create. */
  level: AccessLevel
}

interface ServiceWord {
  connector: string
  label: string
  area?: GoogleAccessArea
  re: RegExp
}

/** Order matters only for the label order on the buttons. */
const SERVICES: readonly ServiceWord[] = [
  { connector: 'google-workspace', area: 'gmail', label: 'Gmail', re: /\b(?:g-?mail|e-?mail inbox|inbox|mailbox)\b/i },
  { connector: 'google-workspace', area: 'sheets', label: 'Google Sheets', re: /\b(?:google\s+)?(?:sheets?|spreadsheets?)\b/i },
  { connector: 'google-workspace', area: 'drive', label: 'Google Drive', re: /\b(?:google\s+)?drive\b/i },
  { connector: 'google-workspace', area: 'docs', label: 'Google Docs', re: /\bgoogle\s+docs?\b|\bgdocs?\b/i },
  { connector: 'google-workspace', area: 'calendar', label: 'Google Calendar', re: /\b(?:google\s+)?calendar\b/i },
  { connector: 'google-workspace', area: 'slides', label: 'Google Slides', re: /\b(?:google\s+)?slides\b/i },
  { connector: 'google-workspace', area: 'forms', label: 'Google Forms', re: /\bgoogle\s+forms?\b/i },
  { connector: 'slack', label: 'Slack', re: /\bslack\b/i },
  { connector: 'notion', label: 'Notion', re: /\bnotion\b/i },
  { connector: 'hubspot', label: 'HubSpot', re: /\bhub\s?spot\b/i },
  { connector: 'airtable', label: 'Airtable', re: /\bairtable\b/i },
  { connector: 'clickup', label: 'ClickUp', re: /\bclick\s?up\b/i },
  { connector: 'linear', label: 'Linear', re: /\blinear\b(?=[^.;]{0,30}\b(?:access|connect|connection|issues?|workspace|permission)\b)|\b(?:connect|access to)\s+linear\b/i },
  { connector: 'github', label: 'GitHub', re: /\bgit\s?hub\b/i },
  { connector: 'stripe', label: 'Stripe', re: /\bstripe\b/i },
  { connector: 'calendly', label: 'Calendly', re: /\bcalendly\b/i },
  { connector: 'cal-com', label: 'Cal.com', re: /\bcal\.com\b/i },
  { connector: 'intercom', label: 'Intercom', re: /\bintercom\b/i },
  { connector: 'sentry', label: 'Sentry', re: /\bsentry\b/i },
  { connector: 'discord', label: 'Discord', re: /\bdiscord\b/i },
  { connector: 'atlassian', label: 'Atlassian', re: /\b(?:atlassian|jira|confluence|bitbucket)\b/i },
  { connector: 'microsoft-365', label: 'Microsoft 365', re: /\b(?:microsoft\s*365|office\s*365|outlook|onedrive|sharepoint)\b/i },
  { connector: 'cloudflare', label: 'Cloudflare', re: /\bcloudflare\b/i },
  { connector: 'supabase', label: 'Supabase', re: /\bsupabase\b/i },
  { connector: 'docuseal', label: 'DocuSeal', re: /\bdocuseal\b/i },
  // Bare "Google" last: only when no product above matched (then it means the whole account).
  { connector: 'google-workspace', label: 'Google', re: /\bgoogle(?:\s+workspace)?\b/i },
]

const ACCESS_WORD = String.raw`(?:access|permissions?|scopes?)`
const GRANT_VERB = String.raw`(?:grant|give|add|enable|turn on|switch on|authori[sz]e|allow|request)`

/** Wording that says an option is about getting access, with or without a service named. */
const INTENT: readonly RegExp[] = [
  // "Add Gmail read access", "grant the card Sheets access", "give it read permission"
  new RegExp(String.raw`\b${GRANT_VERB}\b[^.;!?]{0,50}\b${ACCESS_WORD}\b`, 'i'),
  // "once (read) access is on the card", "after the permission is added"
  new RegExp(String.raw`\b(?:once|after|when|until)\b[^.;!?]{0,30}\b${ACCESS_WORD}\b[^.;!?]{0,20}\b(?:is|are|has been|have been|gets?)\b`, 'i'),
  // "needs Gmail access", "requires read access"
  new RegExp(String.raw`\b(?:needs?|requires?|missing|lacks?)\b[^.;!?]{0,30}\b${ACCESS_WORD}\b`, 'i'),
]

/** "Connect Gmail", "reconnect Google", "once Slack is connected": only with a service named. */
const CONNECT_VERB = /\b(?:re-?connect|connect|link|hook up|authori[sz]e|sign in to|log in to|re-?auth(?:enticate|ori[sz]e)?)\b|\b(?:is|are|gets?|been)\s+(?:re-?)?connected\b/i

function hasAccessIntent(text: string): boolean {
  if (INTENT.some(re => re.test(text))) return true
  return CONNECT_VERB.test(text) && servicesNamedIn(text).length > 0
}

function levelOf(text: string): AccessLevel {
  // Read-only is the default and wins whenever it is said: keep scopes narrow.
  if (/\bread[- ]?(?:only|access|permission)\b|\breadonly\b|\bread\b/i.test(text)) return 'read'
  if (/\b(?:write|edit|send|create|update|draft|post|modify)\b[^.;!?]{0,30}\b(?:access|permission|scope)\b/i.test(text)) return 'write'
  if (/\b(?:write|edit)\s+access\b/i.test(text)) return 'write'
  return 'read'
}

function optionText(opt: Pick<DecisionOption, 'label' | 'next'>): string {
  return `${String(opt.label ?? '')}. ${String(opt.next ?? '')}`
}

/** Does the option's wording say it is about getting access (with or without a known service)? */
export function optionMentionsAccess(opt: Pick<DecisionOption, 'label' | 'next'> | null | undefined): boolean {
  if (!opt) return false
  return hasAccessIntent(optionText(opt))
}

/** The services named in a text, deduped by connector + area, in SERVICES order. */
export function servicesNamedIn(text: string): Array<Omit<AccessNeed, 'level'>> {
  const out: Array<Omit<AccessNeed, 'level'>> = []
  const seen = new Set<string>()
  for (const s of SERVICES) {
    if (!s.re.test(text)) continue
    // Bare "Google" only counts when no Google product was named.
    if (s.connector === 'google-workspace' && !s.area && out.some(o => o.connector === 'google-workspace')) continue
    const key = `${s.connector}:${s.area ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ connector: s.connector, label: s.label, ...(s.area ? { area: s.area } : {}) })
  }
  return out
}

/**
 * The access an option needs: empty unless its wording is about getting access
 * AND it names a service. The label wins when it names one (the `next` text may
 * mention other tools in passing).
 */
export function optionAccessNeeds(opt: Pick<DecisionOption, 'label' | 'next'> | null | undefined): AccessNeed[] {
  if (!opt || !optionMentionsAccess(opt)) return []
  const label = String(opt.label ?? '')
  const all = optionText(opt)
  const named = servicesNamedIn(label).length ? servicesNamedIn(label) : servicesNamedIn(all)
  const level = levelOf(all)
  return named.map(n => ({ ...n, level }))
}

/**
 * The raise-time rule: every option whose wording is about access must name a
 * service the board can connect, so the person gets a button instead of
 * "once access is on the card". Returns one plain error per offending option.
 */
export function accessWordingErrors(options: Array<Pick<DecisionOption, 'label' | 'next'> & { key?: string }> | null | undefined): string[] {
  const errs: string[] = []
  ;(options ?? []).forEach((o, i) => {
    if (!optionMentionsAccess(o)) return
    if (optionAccessNeeds(o).length) return
    const key = o.key || String.fromCharCode(65 + i)
    errs.push(
      `option ${key} ("${String(o.label ?? '').slice(0, 60)}") asks for access but does not name the service, so the person gets no Connect button. ` +
        'Name it in the label, e.g. "Add Gmail read access, then re-run" or "Connect Slack" (Gmail, Google Sheets, Drive, Docs, Calendar, Slides, Forms, Slack, Notion, HubSpot, Airtable, ClickUp, Linear, GitHub, Stripe, …). ' +
        'The decision then shows a Connect button for it and the card resumes by itself once it is connected.',
    )
  })
  return errs
}

/** One short phrase for the needs of an option: "Gmail (read)", "Gmail (read) and Slack". */
export function accessNeedsPhrase(needs: AccessNeed[]): string {
  const parts = needs.map(n => (n.connector === 'google-workspace' && n.area ? `${n.label} (${n.level === 'read' ? 'read-only' : 'read and write'})` : n.label))
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

// ── What the server tells the UI ────────────────────────────────────────────

/**
 * The state of ONE need for ONE card, from the card owner's own connection:
 *   ready           already usable by this card: nothing to click
 *   grant           connected, but this card's bot or workspace is not on the
 *                   owner's "Who can use it" list: one click adds exactly them
 *   connect         not connected (or the sign-in went stale): sign in once
 *   add_permission  connected, but without the permission this needs: approve
 *                   the one extra permission at the provider
 *   allow_bot_read  the card's bot is set to Google drafts only: one click lets
 *                   THAT bot read THIS service, read-only, in this workspace,
 *                   for this owner's cards (obj 902662), then the next step
 *                   (connect / add permission / grant) follows if still needed
 *   blocked         something only Settings can change (a bot pack, work
 *                   assigned by someone else, the server has no sign-in app)
 */
export type AccessState = 'ready' | 'grant' | 'connect' | 'add_permission' | 'allow_bot_read' | 'blocked'

export interface AccessNeedView extends AccessNeed {
  state: AccessState
  /** Button text, or null for ready / blocked. */
  button: string | null
  /** One plain sentence: what is missing and what the button does. */
  text: string
  /** `token` connectors show the masked form in place; `oauth` goes to the provider. */
  connect_kind: 'oauth' | 'token' | null
  /** For `token` connectors: the fields to fill. */
  fields?: Array<{ key: string; label: string; placeholder?: string; secret?: boolean }>
  /** Where Settings handles it, for blocked needs. */
  settings_path: string | null
}

export interface DecisionAccessView {
  decision_id: number
  objective_id: number | null
  /** The person whose connection the card uses. Only they can click. */
  owner_user_id: number | null
  owner_name: string | null
  viewer_is_owner: boolean
  /** Option key → its needs. Options with no needs are left out. */
  options: Record<string, AccessNeedView[]>
  /** The chosen option is waiting for access: the card resumes by itself once every need is ready. */
  waiting: boolean
}

export const CONNECTORS_SETTINGS_PATH = '/settings/connectors'

/** True when every need of the list is usable now. */
export function allReady(needs: Array<Pick<AccessNeedView, 'state'>>): boolean {
  return needs.every(n => n.state === 'ready')
}
