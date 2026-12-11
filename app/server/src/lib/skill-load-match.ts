/**
 * Which skill a tool call loaded, from ids and paths only (obj 902574).
 *
 * A skill is a folder holding `SKILL.md`: `skills/<slug>/SKILL.md`, or a
 * sub-skill `skills/<parent>/<child>/SKILL.md` addressed `parent/child` (the
 * same compound slug the roster and okit use). These helpers return the slug
 * and nothing else: the caller never stores the path, command or file text.
 */

/** A slug segment: what okit accepts (letters, digits, dot, dash, underscore). */
const SEG = '[A-Za-z0-9][A-Za-z0-9._-]*'
const SKILL_PATH_RE = new RegExp(`(?:^|/)skills/(${SEG})(?:/(${SEG}))?/SKILL\\.md$`)
const SKILL_PATH_IN_TEXT_RE = new RegExp(`(?:^|[\\s'"=/])skills/(${SEG})(?:/(${SEG}))?/SKILL\\.md(?=$|[\\s'";|&)<>])`, 'g')
/** Shell commands that READ a file. Anything else naming a SKILL.md (an edit, a write, a grep) is not a load. */
const SHELL_READERS = /(?:^|[\s;&|(])(cat|head|tail|less|more|bat|sed\s+-n|awk)\s/

function slugOf(parent: string, child: string | undefined): string | null {
  if (parent === '..' || child === '..' || parent === '.' || child === '.') return null
  return child ? `${parent}/${child}` : parent
}

/** The skill slug a Read / read_file of this path loaded, or null. */
export function skillFromPath(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath) return null
  const m = filePath.replace(/\\/g, '/').match(SKILL_PATH_RE)
  return m ? slugOf(m[1], m[2]) : null
}

/** Skill slugs a shell command READ (`cat …/skills/x/SKILL.md`). Writes and greps are ignored. */
export function skillsFromShellCommand(command: unknown): string[] {
  if (typeof command !== 'string' || !command.includes('SKILL.md')) return []
  if (!SHELL_READERS.test(command)) return []
  // A redirect INTO a SKILL.md is a write, not a load.
  if (/>\s*\S*SKILL\.md/.test(command)) return []
  const out = new Set<string>()
  for (const m of command.matchAll(SKILL_PATH_IN_TEXT_RE)) {
    const s = slugOf(m[1], m[2])
    if (s) out.add(s)
  }
  return [...out]
}

/** The skill a harness `Skill` tool call invoked (`{ skill: "<slug>" }`), or null. */
export function skillFromSkillTool(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as Record<string, unknown>).skill ?? (input as Record<string, unknown>).name
  if (typeof raw !== 'string') return null
  // Plugin skills are `plugin:skill`; keep the slug readable and id-shaped.
  const s = raw.trim()
  return new RegExp(`^${SEG}(?::${SEG})?(?:/${SEG})?$`).test(s) ? s : null
}
