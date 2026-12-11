/**
 * Was a card session READ-ONLY? (obj 902832, L-27 C3 option A.)
 *
 * The answer comes from facts the server already has: the session transcript
 * lists every tool call the worker made. This file PROVES read-only for the
 * sessions it can and answers "cannot tell" for everything else. It never
 * looks at a card title or at what the worker says about itself.
 *
 * FAIL CLOSED. A tool this file does not know, a shell command it cannot read,
 * a sub-agent (its tool calls are not in this transcript), any use of a secret
 * from the environment, any network call that is not a plain GET, any git or
 * gh command that changes something: the answer is `readOnly: false` with the
 * reason, and the card waits for a person in `review` exactly as before.
 *
 * What still counts as read-only (bookkeeping on the card's own control plane,
 * never an outside write, send or spend): saving its own NOTES.md / ARTIFACT.md
 * / live files and progress, a knowledge-base decision note or flag, and
 * scratch files inside its own sandbox.
 *
 * Pure: no DB, no fs. The caller hands it the transcript lines.
 */

export interface ReadOnlyVerdict {
  readOnly: boolean
  /** Why it is not provably read-only (first few reasons, plain words). Empty when read-only. */
  reasons: string[]
  /** Tool calls this file looked at. The caller cross-checks it with the session's own count. */
  toolCalls: number
}

/** Built-in tools that only read. */
const READ_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch', 'TodoWrite', 'TodoRead', 'ToolSearch', 'Skill',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'BashOutput',
])

/** MCP tools that only read (Google through the host broker, the card browser's look-only calls). */
const READ_MCP_TOOLS = new Set([
  'mcp__google-workspace__gmail_list_inbox', 'mcp__google-workspace__gmail_read_message',
  'mcp__google-workspace__gmail_search', 'mcp__google-workspace__gmail_read_thread',
  'mcp__google-workspace__calendar_list_events',
  'mcp__google-workspace__drive_search', 'mcp__google-workspace__drive_list', 'mcp__google-workspace__drive_get_file',
  'mcp__google-workspace__docs_read', 'mcp__google-workspace__sheets_read',
  'mcp__google-workspace__slides_read', 'mcp__google-workspace__forms_read',
  'mcp__playwright__browser_navigate', 'mcp__playwright__browser_navigate_back', 'mcp__playwright__browser_snapshot',
  'mcp__playwright__browser_take_screenshot', 'mcp__playwright__browser_console_messages',
  'mcp__playwright__browser_network_requests', 'mcp__playwright__browser_network_request',
  'mcp__playwright__browser_wait_for', 'mcp__playwright__browser_close', 'mcp__playwright__browser_resize',
  'mcp__playwright__browser_tabs', 'mcp__playwright__browser_find', 'mcp__playwright__browser_hover',
])

/** A file the worker may write without it being an outside write: its own sandbox and scratch. */
const SCRATCH_PREFIXES = ['/tmp/', '/workspace/', '/home/jailuser/']

function isScratchPath(p: unknown): boolean {
  if (typeof p !== 'string' || !p || p.includes('..')) return false
  if (SCRATCH_PREFIXES.some(pre => p.startsWith(pre))) return true
  return /\/objective-memory\/\d+\//.test(p)
}

/**
 * Shell variables a read-only command may name. Anything else that looks like
 * an environment variable may be a secret from the session env, so the command
 * is not provably read-only.
 */
const SAFE_VARS = new Set([
  'CC_SESSION_TOKEN', 'H', 'M', 'KB', 'HOME', 'PWD', 'USER', 'PATH', 'TMPDIR', 'CC_BROWSER_LAUNCHER', 'CC_OBJECTIVE_ID',
  'CC_WORKTREE_ROOT', 'CC_LIVE_SCRIPT', 'CC_REVIEW_CHECKOUT', 'PR_URL', 'f', 'i', 'id', 'n', 'p', 'x', 'file', 'dir', 'path',
])

/** Commands that only read or print, whatever their arguments. */
const READ_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'sort', 'uniq', 'cut', 'tr', 'echo', 'printf', 'pwd', 'cd',
  'date', 'jq', 'stat', 'file', 'du', 'df', 'tree', 'which', 'basename', 'dirname', 'realpath', 'readlink', 'true', 'false',
  'test', '[', '[[', 'diff', 'cmp', 'column', 'nl', 'tac', 'rev', 'sleep', 'mkdir', 'touch', 'whoami', 'hostname', 'uname', 'id',
  'sha256sum', 'md5sum', 'base64', 'od', 'xxd', 'strings', 'less', 'more', 'seq', 'expr', 'type', 'command', 'ps', 'export',
])

const GIT_READ = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'blame', 'grep', 'remote', 'describe',
  'cat-file', 'shortlog', 'merge-base', 'name-rev', 'for-each-ref', 'show-ref', 'ls-remote', 'fetch', 'tag', 'worktree', 'config', 'reflog',
])
const GH_READ: Record<string, Set<string>> = {
  pr: new Set(['view', 'list', 'checks', 'diff', 'status']),
  issue: new Set(['view', 'list', 'status']),
  run: new Set(['view', 'list']),
  workflow: new Set(['view', 'list']),
  repo: new Set(['view']),
  release: new Set(['view', 'list']),
  label: new Set(['list']),
  search: new Set(['code', 'commits', 'issues', 'prs', 'repos']),
}

/** Control-plane writes that are the card's own bookkeeping (path patterns on the app's own port). */
const OWN_BOOKKEEPING = [
  /^\/api\/internal\/objectives\/\d+\/memory\/file$/,
  /^\/api\/internal\/objectives\/\d+\/progress$/,
  /^\/api\/docs\/file$/,
  /^\/api\/kb-wiki\/flags$/,
]
/** Control-plane paths that are never read-only, even as a GET. */
const CONTROL_PLANE_REFUSED = [/^\/api\/secrets-broker\//, /^\/api\/session-broker\//]

const LOCAL_HOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s'"]*)?$/

function words(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
}

function unquote(w: string): string {
  return (w.startsWith('"') && w.endsWith('"')) || (w.startsWith("'") && w.endsWith("'")) ? w.slice(1, -1) : w
}

const CURL_BODY_FLAGS = /^(-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|--form-string|-T|--upload-file)$/
const CURL_VALUE_FLAGS = new Set(['-H', '--header', '-o', '--output', '-w', '--write-out', '-m', '--max-time', '-A', '--user-agent', '--connect-timeout', '-e', '--referer', '--retry', '-r', '--range'])
const CURL_REFUSED_FLAGS = /^(-u|--user|-K|--config|-b|--cookie|-c|--cookie-jar|--oauth2-bearer|-E|--cert|--key|-x|--proxy|--netrc|-n)$/

function curlRefusal(args: string[]): string | null {
  let method = ''
  let hasBody = false
  let getMode = false
  const urls: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = unquote(args[i])
    if (a === '-X' || a === '--request') { method = unquote(args[++i] ?? '').toUpperCase(); continue }
    if (/^-X[A-Z]+$/.test(a)) { method = a.slice(2); continue }
    if (a === '-G' || a === '--get') { getMode = true; continue }
    if (CURL_BODY_FLAGS.test(a)) { hasBody = true; i++; continue }
    if (CURL_REFUSED_FLAGS.test(a)) return `curl ${a}`
    if (CURL_VALUE_FLAGS.has(a)) { i++; continue }
    if (a.startsWith('-')) {
      if (/^-[sSLfkIivG#]+$/.test(a)) { if (a.includes('G')) getMode = true; continue }
      if ( /^--(silent|show-error|location|fail|compressed|head|include|verbose|insecure|no-progress-meter|fail-with-body)$/.test(a)) continue
      return `curl flag ${a.slice(0, 30)}`
    }
    urls.push(a)
  }
  if (urls.length !== 1) return 'curl without exactly one URL'
  const url = urls[0]
  if (!/^https?:\/\//.test(url)) return 'curl URL is not plain http(s)'
  if (/[`]|\$\(/.test(url)) return 'curl URL is built at run time'
  const local = LOCAL_HOST_RE.exec(url.split('?')[0])
  const isWrite = (method && method !== 'GET' && method !== 'HEAD') || (hasBody && !getMode)
  if (local) {
    const path = local[3] ?? '/'
    if (CONTROL_PLANE_REFUSED.some(re => re.test(path))) return `control-plane call ${path.slice(0, 60)}`
    if (!isWrite) return null
    return OWN_BOOKKEEPING.some(re => re.test(path)) ? null : `control-plane write ${path.slice(0, 60)}`
  }
  if (isWrite) return 'network call that is not a plain GET'
  if (/\$/.test(url)) return 'curl URL uses a variable'
  return null
}

const NODE_SCRIPT_REFUSED = /\b(fetch|http|https|net|tls|dgram|child_process|spawn|exec|execSync|writeFile|writeFileSync|appendFile|unlink|rmSync|rm|rename|process\.env|require\(\s*['"](?!fs['"]))/

function nodeRefusal(args: string[]): string | null {
  const first = unquote(args[0] ?? '')
  if (first === '-e' || first === '-pe' || first === '-p') {
    const script = unquote(args[1] ?? '')
    if (!script) return 'node with no inline script'
    return NODE_SCRIPT_REFUSED.test(script) ? 'node inline script does more than read and print' : null
  }
  // The live-progress helper: progress and children only (fanout files cards).
  if (/(^|\/)cc-live\.mjs$/.test(first)) {
    const sub = unquote(args[1] ?? '')
    return sub === 'progress' || sub === 'children' ? null : `cc-live ${sub || '(no command)'}`
  }
  // The card browser launcher: look-only.
  if (first === '$CC_BROWSER_LAUNCHER') {
    const sub = unquote(args[1] ?? '')
    return sub === 'check' || sub === 'screenshot' ? null : `browser launcher ${sub || '(no command)'}`
  }
  return 'node running a script file'
}

/** Why one simple command (no pipes, no `&&`) is not provably read-only; null when it is. */
function segmentRefusal(segment: string): string | null {
  let w = words(segment.trim())
  // Leading `NAME=value` assignments are local shell variables.
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1)
  if (w.length === 0) return null
  const head = w[0]
  const args = w.slice(1)
  if (head === '{' || head === '}' || head === 'then' || head === 'fi' || head === 'do' || head === 'done' || head === 'else') {
    return args.length ? segmentRefusal(args.join(' ')) : null
  }
  if (head === 'if' || head === 'while' || head === 'until' || head === '!') return segmentRefusal(args.join(' '))
  if (head === 'for') return null // `for x in a b c`: the body follows as its own segments
  if (/^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(head)) return segmentRefusal(args.join(' ')) // `put() { …`
  if (head === 'put') return null // the documented memory-file helper: its body was checked where it was defined
  if (READ_COMMANDS.has(head)) return null
  switch (head) {
    case 'sed':
      return args.some(a => /^-[a-zA-Z]*i/.test(a) || a === '--in-place') ? 'sed -i' : null
    case 'awk':
      return /system\s*\(|getline|print\s*>/.test(args.join(' ')) ? 'awk that runs or writes' : null
    case 'find':
      return args.some(a => /^-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(a)) ? 'find that runs or deletes' : null
    case 'git': {
      const sub = args.find(a => !a.startsWith('-') && !/^[A-Za-z_.]+=/.test(a)) ?? ''
      if (!GIT_READ.has(sub)) return `git ${sub || '(no command)'}`
      const rest = args.slice(args.indexOf(sub) + 1)
      if (sub === 'branch' && rest.some(a => /^-[dDmMcC]$|^--(delete|move|copy|set-upstream)/.test(a))) return 'git branch change'
      if (sub === 'tag' && rest.some(a => !a.startsWith('-l') && a !== '--list' && !a.startsWith('-n'))) return 'git tag change'
      if (sub === 'remote' && rest.some(a => /^(add|remove|rm|rename|set-url|prune)$/.test(a))) return 'git remote change'
      if (sub === 'worktree' && unquote(rest[0] ?? '') !== 'list') return 'git worktree change'
      if (sub === 'config' && !rest.some(a => /^--(get|list|get-all|get-regexp)$|^-l$/.test(a))) return 'git config change'
      return null
    }
    case 'gh': {
      const area = unquote(args[0] ?? '')
      if (area === 'api') {
        const joined = args.join(' ')
        if (/(^|\s)(-X|--method|-f|-F|--field|--raw-field|--input)(\s|=|$)/.test(joined)) return 'gh api that is not a plain GET'
        return /graphql/.test(joined) ? 'gh api graphql' : null
      }
      const sub = unquote(args[1] ?? '')
      return GH_READ[area]?.has(sub) ? null : `gh ${area} ${sub}`.trim()
    }
    case 'curl':
      return curlRefusal(args)
    case 'node':
      return nodeRefusal(args)
    default:
      return `shell command ${head.slice(0, 40)}`
  }
}

/** Why a whole Bash command is not provably read-only; null when it is. */
export function shellCommandRefusal(command: unknown): string | null {
  if (typeof command !== 'string' || !command.trim()) return 'empty shell command'
  if (command.length > 8000) return 'shell command too long to check'
  if (/`/.test(command)) return 'shell backticks'
  if (/<\(|<<<|\beval\b|\bsource\b|\bsudo\b|\bnohup\b|\bxargs\b|\bsh\s+-c\b|\bbash\b|\bpython3?\b|\bnpx\b|\bnpm\b|\bpnpm\b|\byarn\b|\btsx\b/.test(command)) {
    return 'shell construct that can run other code'
  }
  for (const m of command.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
    if (!SAFE_VARS.has(m[1])) return `uses the environment variable ${m[1].slice(0, 40)}`
  }
  // Heredocs: the body is data for the command on the first line. Only a quoted
  // delimiter (no expansion inside) is read; the body is dropped before splitting.
  let text = command
  if (/<<-?\s*[A-Za-z_]/.test(text)) return 'heredoc with expansion'
  text = text.replace(/<<-?\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, ' ')
  if (/<</.test(text)) return 'heredoc that could not be read'
  // Redirects: only into scratch (or /dev/null), `2>&1` style fd copies are fine.
  for (const m of text.matchAll(/(?:\d|&)?>>?\s*(&\d|"[^"]*"|'[^']*'|[^\s;|&)]+)/g)) {
    const target = unquote(m[1]).replace(/^~\//, '/home/jailuser/')
    if (/^&\d$/.test(target) || target === '/dev/null') continue
    if (!isScratchPath(target) && target.startsWith('/')) return `writes ${target.slice(0, 60)}`
    if (/^\$/.test(target)) return 'writes to a path built at run time'
  }
  text = text.replace(/(?:\d|&)?>>?\s*(&\d|"[^"]*"|'[^']*'|[^\s;|&)]+)/g, ' ')
  // A lone `&` puts a job in the background: its end is not in this transcript.
  if (/(^|[^&>])&(?!&)/.test(text)) return 'background job'
  // Split into simple commands. Over-splitting (inside quotes) can only refuse more.
  const segments = text.split(/&&|\|\||[;|\n]|\$\(|\(|\)/)
  for (const s of segments) {
    const why = segmentRefusal(s)
    if (why) return why
  }
  return null
}

/** Why one tool call is not provably read-only; null when it is. */
export function toolCallRefusal(name: unknown, input: Record<string, unknown>): string | null {
  if (typeof name !== 'string' || !name) return 'unnamed tool call'
  if (READ_TOOLS.has(name) || READ_MCP_TOOLS.has(name)) return null
  switch (name) {
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const p = input.file_path ?? input.notebook_path
      return isScratchPath(p) ? null : `wrote a file outside its sandbox (${String(p ?? '?').slice(0, 80)})`
    }
    case 'Bash':
      return shellCommandRefusal(input.command)
    case 'Task':
    case 'Agent':
    case 'Workflow':
      return 'used a sub-agent (its tool calls are not in this transcript)'
    default:
      return `used the tool ${name.slice(0, 80)}`
  }
}

/**
 * Read one session transcript (stream-json lines). `readOnly` is true only when
 * every tool call in it is provably read-only AND the lines parsed. A transcript
 * with no readable line at all is "cannot tell".
 */
export function classifyTranscriptReadOnly(lines: readonly string[]): ReadOnlyVerdict {
  const reasons: string[] = []
  let toolCalls = 0
  let parsed = 0
  /** The LAST `result` event: a clean success. */
  let cleanEnd = false
  const note = (why: string) => { if (reasons.length < 5 && !reasons.includes(why)) reasons.push(why) }
  for (const line of lines) {
    if (!line.trim()) continue
    let event: Record<string, unknown>
    try { event = JSON.parse(line) as Record<string, unknown> } catch { continue }
    parsed++
    // Another engine's transcript (no `type`): its tool calls have a shape this file does not read.
    if (typeof event.type !== 'string') { note('the transcript is from an engine this check does not read'); continue }
    if (event.type === 'result') cleanEnd = event.is_error !== true && event.subtype === 'success'
    if (event.type !== 'assistant' || !event.message) continue
    const content = (event.message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type !== 'tool_use') continue
      toolCalls++
      const why = toolCallRefusal(block.name, (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>)
      if (why) note(why)
    }
  }
  if (parsed === 0) note('the session transcript could not be read')
  else if (!cleanEnd) note('the session did not end cleanly')
  return { readOnly: reasons.length === 0, reasons, toolCalls }
}
