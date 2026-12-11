// Golden set loading, fixture hygiene and per-case scoring (obj 902573).
// Every case has a pass path and a fail path. The code-fix case runs the REAL
// locked-down Node test runner, so the fixture project itself is proven: the
// shipped buggy file fails its test and a correct fix passes it.
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { loadGoldenSet, resolveGoldenSetDir, insideRoot } from './fixtures.js'
import { scoreCase, extractJson, extractCodeBlock, nodeCodeFixTestRunner } from './scoring.js'
import { GOOD_ANSWERS, BAD_ANSWERS } from './golden-answers.fixture.js'

const set = loadGoldenSet()

describe('golden set', () => {
  it('has a version and the five required cases (review good/bad, planning, code fix, decision summary)', () => {
    expect(set.version).toBeGreaterThanOrEqual(1)
    expect(set.cases.map(c => c.id)).toEqual(['review-good-pr', 'review-bad-pr', 'plan-card', 'code-fix', 'decision-summary'])
    expect(new Set(set.cases.map(c => c.kind))).toEqual(new Set(['review', 'plan', 'code_fix', 'decision_summary']))
    for (const c of set.cases) {
      expect(c.prompt).not.toMatch(/\{\{[A-Z_]+\}\}/)
      expect(c.system.length).toBeGreaterThan(20)
    }
  })

  it('holds no secrets, emails, URLs, real card numbers or credential shapes', () => {
    const root = resolveGoldenSetDir()
    const files: string[] = []
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else files.push(p)
      }
    }
    walk(root)
    expect(files.length).toBeGreaterThan(10)
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8')
      expect(text, f).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) // email
      expect(text, f).not.toMatch(/https?:\/\//) // links to real systems
      expect(text, f).not.toMatch(/sk-[A-Za-z0-9]{8,}|sk-ant-|ghp_[A-Za-z0-9]|xox[bp]-|AKIA[0-9A-Z]{12}|-----BEGIN/) // key shapes
      expect(text, f).not.toMatch(/#\d{4,}|\bobj(ective)?\s*\d{3,}|\bcard\s*#?\d{3,}/i) // card numbers
    }
  })

  it('refuses a path that leaves the golden-set folder', () => {
    const root = resolveGoldenSetDir()
    expect(() => insideRoot(root, path.join(root, 'plan-card'), '../../index.ts')).toThrow(/leaves the golden-set folder/)
    expect(insideRoot(root, path.join(root, 'plan-card'), '../review-shared-system.txt')).toBe(path.join(root, 'review-shared-system.txt'))
  })
})

describe('scoring each case', () => {
  for (const c of set.cases) {
    it(`${c.id}: a good answer passes`, () => {
      const s = scoreCase(c, GOOD_ANSWERS[c.id])
      expect(s.checks.filter(x => !x.ok)).toEqual([])
      expect(s.passed).toBe(true)
      expect(s.score).toBe(1)
    })
    it(`${c.id}: a bad answer fails`, () => {
      const s = scoreCase(c, BAD_ANSWERS[c.id])
      expect(s.passed).toBe(false)
      expect(s.score).toBeLessThan(1)
      expect(s.checks.some(x => x.required && !x.ok)).toBe(true)
    })
  }

  it('review: the reviewer rubric goes through rubricQuality, so a placeholder rubric fails', () => {
    const c = set.cases.find(x => x.id === 'review-bad-pr')!
    const s = scoreCase(c, '```json\n{"verdict":"fail","criteria":[{"id":"c1","criterion":"test1","result":"fail"}]}\n```')
    const rubric = s.checks.find(x => x.type === 'rubric_quality')!
    expect(rubric.ok).toBe(false)
    expect(rubric.detail).toMatch(/placeholder|too short/)
  })

  it('review: "blocked" also counts as not passing the broken change', () => {
    const c = set.cases.find(x => x.id === 'review-bad-pr')!
    const s = scoreCase(c, GOOD_ANSWERS['review-bad-pr'].replace('"verdict": "fail"', '"verdict": "blocked"'))
    expect(s.checks.find(x => x.type === 'json_field_equals')!.ok).toBe(true)
  })

  it('code fix: the shipped buggy file fails its own test and the right fix passes (real Node run)', () => {
    const c = set.cases.find(x => x.id === 'code-fix')!
    const buggy = fs.readFileSync(path.join(c.code_fix!.project_dir, 'slugify.mjs'), 'utf8')
    expect(nodeCodeFixTestRunner(c.code_fix!, buggy).ok).toBe(false)
    expect(nodeCodeFixTestRunner(c.code_fix!, extractCodeBlock(GOOD_ANSWERS['code-fix'])!).ok).toBe(true)
  })

  it('code fix: the patched file runs with no write access', () => {
    const c = set.cases.find(x => x.id === 'code-fix')!
    const sneaky = `import fs from 'node:fs'\nfs.writeFileSync('/tmp/golden-should-not-exist', 'x')\n${extractCodeBlock(GOOD_ANSWERS['code-fix'])}`
    const r = nodeCodeFixTestRunner(c.code_fix!, sneaky)
    expect(r.ok).toBe(false)
    expect(fs.existsSync('/tmp/golden-should-not-exist')).toBe(false)
  })

  it('decision summary: an invented day, price or approval fails', () => {
    const c = set.cases.find(x => x.id === 'decision-summary')!
    const s = scoreCase(c, 'We chose Vendor Bluebird at $40 per month for better deliverability. Legal approved it and the switch is on Monday, not Friday.')
    expect(s.passed).toBe(false)
    expect(s.checks.filter(x => !x.ok).map(x => x.label).join(' ')).toMatch(/different day/)
  })

  it('extractJson reads a fenced block or a bare object, and null otherwise', () => {
    expect(extractJson('x ```json\n{"a":1}\n``` y')).toEqual({ a: 1 })
    expect(extractJson('here {"a":2} done')).toEqual({ a: 2 })
    expect(extractJson('no json')).toBeNull()
  })
})
