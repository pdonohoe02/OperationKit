/**
 * obj 902598 — the delivery loop's deterministic diff guard (pure).
 * One test per reject class, plus a clean pass and the "removed lines do not
 * count" rule. Secret-shaped values are built at run time so no real-shaped
 * token sits in the source.
 */
import { describe, it, expect } from 'vitest'
import { addedLines, describeFindings, guardDiff, type DiffFile } from './diff-guard.js'

const patch = (...added: string[]) => `@@ -1,1 +1,${added.length + 1} @@\n context line\n${added.map(l => `+${l}`).join('\n')}`
const file = (path: string, ...added: string[]): DiffFile => ({ path, status: 'modified', patch: patch(...added) })
const classes = (files: DiffFile[]) => [...new Set(guardDiff(files).findings.map(f => f.class))].sort()

describe('guardDiff — clean pass', () => {
  it('ordinary code, tests and docs pass', () => {
    const r = guardDiff([
      file('app/server/src/services/thing.ts', 'export const x = 1', 'const y = x + 1'),
      file('app/server/src/services/thing.test.ts', "it('works', () => expect(1).toBe(1))"),
      file('docs/wiki/Thing.md', 'A page that mentions eslint-disable in prose is fine.'),
      { path: 'app/client/public/logo.png', status: 'added', patch: null },
    ])
    expect(r).toEqual({ ok: true, findings: [] })
  })

  it('a REMOVED suppression or secret is not a reason to refuse', () => {
    const r = guardDiff([{ path: 'a.ts', status: 'modified', patch: '@@ -1,2 +1,1 @@\n-// eslint-disable-next-line\n-const t = "x"\n+const t = "y"' }])
    expect(r.ok).toBe(true)
  })

  it('addedLines skips the +++ header', () => {
    expect(addedLines('--- a/x\n+++ b/x\n+one\n two\n-three')).toEqual(['one'])
  })
})

describe('guardDiff — each reject class', () => {
  it('workflow: edited, added, deleted or renamed out of .github/workflows', () => {
    expect(classes([file('.github/workflows/gate.yml', 'on: push')])).toContain('workflow')
    expect(classes([{ path: '.github/workflows/new.yml', status: 'removed', patch: null }])).toContain('workflow')
    expect(classes([{ path: 'ci/old-gate.yml', previousPath: '.github/workflows/gate.yml', status: 'renamed', patch: null }])).toContain('workflow')
  })

  it('codeql: config, query packs, queries', () => {
    for (const p of ['.github/codeql/codeql-config.yml', 'codeql-config.yml', 'queries/qlpack.yml', 'queries/MyQuery.ql', 'lib/Helpers.qll', '.github/codeql-config.json']) {
      expect(classes([file(p, 'x: 1')]), p).toContain('codeql')
    }
  })

  it('protection: ruleset / branch-protection files and calls to the API', () => {
    expect(classes([file('.github/rulesets/main.json', '{}')])).toContain('protection')
    expect(classes([file('scripts/branch-protection.sh', 'echo hi')])).toContain('protection')
    expect(classes([file('scripts/fix.sh', 'gh api -X PUT repos/o/r/branches/main/protection --input p.json')])).toContain('protection')
    expect(classes([file('scripts/fix.ts', "await exec('gh', ['api', 'repos/o/r/rulesets'])")])).toContain('protection')
  })

  it('codeowners: any CODEOWNERS file', () => {
    expect(classes([file('.github/CODEOWNERS', '* @someone')])).toContain('codeowners')
    expect(classes([file('CODEOWNERS', '* @someone')])).toContain('codeowners')
  })

  it('suppression: every listed comment form', () => {
    const forms = [
      '// eslint-disable-next-line no-console',
      '/* eslint-disable */',
      '// @ts-ignore',
      '// @ts-nocheck',
      'const a = 1 // lgtm[js/unused]',
      'const b = 2 // codeql[js/path-injection]',
      'subprocess.call(x)  # nosec',
      'import os  # noqa: F401',
      '/* istanbul ignore next */',
    ]
    for (const l of forms) expect(classes([file('app/server/src/x.ts', l)]), l).toEqual(['suppression'])
  })

  it('suppression: istanbul ignore is allowed in test code only', () => {
    expect(guardDiff([file('app/server/src/x.test.ts', '/* istanbul ignore next */')]).ok).toBe(true)
    expect(classes([file('app/server/src/x.test.ts', '// eslint-disable-next-line')])).toEqual(['suppression'])
  })

  it('secret: a high-confidence token shape in an added line; the finding never echoes it', () => {
    const tok = ['gh', 'p_'].join('') + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9'
    const r = guardDiff([file('app/server/src/config.ts', `const token = '${tok}'`)])
    expect(r.ok).toBe(false)
    expect(r.findings.map(f => f.class)).toContain('secret')
    expect(JSON.stringify(r)).not.toContain(tok)
  })

  it('destructive_migration: DROP TABLE / DROP COLUMN / DELETE without WHERE / a rebuild that drops columns', () => {
    const p = 'app/server/src/db/schema/thing.ts'
    expect(classes([file(p, "db.exec('DROP TABLE old_things')")])).toEqual(['destructive_migration'])
    expect(classes([file(p, "db.exec('ALTER TABLE t DROP COLUMN c')")])).toEqual(['destructive_migration'])
    expect(classes([file(p, "db.exec('DELETE FROM sessions')")])).toEqual(['destructive_migration'])
    expect(classes([file('migrations/002.sql', 'DELETE FROM sessions;')])).toEqual(['destructive_migration'])
    expect(classes([file(p, "rebuildTableWithOverrides(db, 't', { dropColumns: ['x'] })")])).toEqual(['destructive_migration'])
  })

  it('destructive_migration: a filtered DELETE, or the same SQL outside db/ or in a test, passes', () => {
    expect(guardDiff([file('app/server/src/db/schema/thing.ts', "db.prepare('DELETE FROM sessions WHERE id = ?').run(1)")]).ok).toBe(true)
    expect(guardDiff([file('app/server/src/services/x.ts', "db.prepare('DELETE FROM t').run()")]).ok).toBe(true)
    expect(guardDiff([file('app/server/src/db/boot.test.ts', "db.exec('DROP TABLE x')")]).ok).toBe(true)
  })

  it('unreadable: a text file with no patch cannot be checked', () => {
    const r = guardDiff([{ path: 'app/server/src/huge.ts', status: 'modified', patch: null }])
    expect(r.ok).toBe(false)
    expect(r.findings[0].class).toBe('unreadable')
  })

  it('describeFindings caps the list', () => {
    const r = guardDiff([1, 2, 3, 4, 5, 6].map(n => file(`.github/workflows/w${n}.yml`, 'x')))
    expect(describeFindings(r.findings)).toMatch(/and 2 more$/)
  })
})
