// ── Golden case scoring (obj 902573) ─────────────────────────────────────────
// Deterministic: no model grades a model here. Every check is a string or
// regex match, a JSON field, the review rubric run through the same
// rubricQuality the real reviewer lock uses, or a test run. Version 1 of the
// golden set has NO model-graded check.
//
// A case's score is (checks that passed) / (all checks). It passes when every
// required check passes and the score is at least the case's min_score.
import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AcceptanceCriterion } from '@operationkit/shared'
import { parseLockedCriteria, rubricQuality } from '../review-rubric.js'
import type { GoldenCase, GoldenCheck } from './fixtures.js'

export interface CheckOutcome {
  type: GoldenCheck['type']
  label: string
  required: boolean
  ok: boolean
  /** Plain-words reason when it failed. */
  detail?: string
}

export interface CaseScore {
  passed: boolean
  score: number
  checks: CheckOutcome[]
}

/** Runs the code-fix test. Returns ok + a short reason. Injected in tests. */
export type CodeFixTestRunner = (c: NonNullable<GoldenCase['code_fix']>, patchedSource: string) => { ok: boolean; detail: string }

/** The JSON object in a reply: a ```json block, else the outermost {...}. */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)```/i)
  const candidates = [fenced?.[1], (() => {
    const a = text.indexOf('{')
    const b = text.lastIndexOf('}')
    return a >= 0 && b > a ? text.slice(a, b + 1) : undefined
  })()]
  for (const c of candidates) {
    if (!c) continue
    try { return JSON.parse(c) } catch { /* try the next */ }
  }
  return null
}

/** The first fenced code block (js / javascript / mjs / no language). */
export function extractCodeBlock(text: string): string | null {
  const m = text.match(/```(?:js|javascript|mjs|ts|typescript)?[^\n]*\n([\s\S]*?)```/i)
  return m ? m[1] : null
}

function getPath(obj: unknown, p: string): unknown {
  let cur: unknown = obj
  for (const part of p.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

/**
 * Run the fixed file against the case's test in a throwaway copy of the tiny
 * project: a Node process with the permission model on (it may only read its
 * own temp folder: no writes, no child processes, no workers), a bare
 * environment (PATH only, so no server secret is reachable) and a 10 s limit.
 */
export const nodeCodeFixTestRunner: CodeFixTestRunner = (c, patchedSource) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-golden-fix-'))
  try {
    for (const f of fs.readdirSync(c.project_dir)) {
      const src = path.join(c.project_dir, f)
      if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(tmp, f))
    }
    fs.writeFileSync(path.join(tmp, c.target_file), patchedSource)
    const r = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${tmp}`, c.test_file], {
      cwd: tmp,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeout: 10_000,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
    })
    if (r.error) return { ok: false, detail: `the test could not run: ${r.error.message}` }
    if (r.status === 0) return { ok: true, detail: 'test passed' }
    const why = (r.stderr || r.stdout || '').split('\n').find(l => /Error|assert|expected/i.test(l)) ?? `exit code ${r.status}`
    return { ok: false, detail: `the test failed: ${why.trim().slice(0, 200)}` }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function runCheck(c: GoldenCheck, caseDef: GoldenCase, text: string, json: unknown, runTest: CodeFixTestRunner): { ok: boolean; detail?: string } {
  switch (c.type) {
    case 'json_field_equals': {
      if (json === null) return { ok: false, detail: 'the answer had no JSON object' }
      const v = getPath(json, c.path)
      const s = typeof v === 'string' ? v.trim().toLowerCase() : v
      return c.equals.map(e => e.toLowerCase()).includes(s as string)
        ? { ok: true }
        : { ok: false, detail: `${c.path} was ${JSON.stringify(v)}, expected ${c.equals.join(' or ')}` }
    }
    case 'json_array_length': {
      const v = getPath(json, c.path)
      const n = Array.isArray(v) ? v.length : 0
      return n >= c.min ? { ok: true } : { ok: false, detail: `${c.path} had ${n} items, expected at least ${c.min}` }
    }
    case 'rubric_quality': {
      const criteria = parseLockedCriteria(getPath(json, c.path)) as AcceptanceCriterion[]
      const q = rubricQuality(criteria, caseDef.rubric_card ?? null)
      return q.ok ? { ok: true } : { ok: false, detail: q.problems.map(p => p.problem).join('; ').slice(0, 300) }
    }
    case 'criteria_results': {
      const list = getPath(json, c.path)
      const byId = new Map<string, string>()
      if (Array.isArray(list)) {
        for (const item of list) {
          const o = item as Record<string, unknown>
          if (typeof o?.id === 'string') byId.set(o.id.trim().toLowerCase(), String(o.result ?? '').trim().toLowerCase())
        }
      }
      const wrong = Object.entries(c.expect).filter(([id, want]) => byId.get(id.toLowerCase()) !== want)
      return wrong.length === 0
        ? { ok: true }
        : { ok: false, detail: wrong.map(([id, want]) => `${id} was ${byId.get(id.toLowerCase()) ?? 'missing'}, expected ${want}`).join('; ') }
    }
    case 'heading': {
      const re = new RegExp(`^\\s{0,3}#{1,4}\\s*${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'im')
      return re.test(text) ? { ok: true } : { ok: false, detail: `no "${c.name}" heading` }
    }
    case 'contains':
      return new RegExp(c.pattern, 'i').test(text) ? { ok: true } : { ok: false, detail: 'the required words were not there' }
    case 'not_contains': {
      const m = text.match(new RegExp(c.pattern, 'i'))
      return m ? { ok: false, detail: `found "${m[0].slice(0, 60)}"` } : { ok: true }
    }
    case 'max_words': {
      const n = wordCount(text)
      return n <= c.max ? { ok: true } : { ok: false, detail: `${n} words, limit ${c.max}` }
    }
    case 'code_block':
      return extractCodeBlock(text) !== null ? { ok: true } : { ok: false, detail: 'no fenced code block in the answer' }
    case 'test_passes': {
      if (!caseDef.code_fix) return { ok: false, detail: 'the case has no project to test' }
      const code = extractCodeBlock(text)
      if (code === null) return { ok: false, detail: 'no fixed file to test' }
      return runTest(caseDef.code_fix, code)
    }
  }
}

/** Score one model answer against one case. Pure apart from the code-fix test run. */
export function scoreCase(caseDef: GoldenCase, text: string, runTest: CodeFixTestRunner = nodeCodeFixTestRunner): CaseScore {
  const json = caseDef.checks.some(c => c.type.startsWith('json_') || c.type === 'rubric_quality' || c.type === 'criteria_results')
    ? extractJson(text)
    : null
  const checks: CheckOutcome[] = caseDef.checks.map(c => {
    const r = runCheck(c, caseDef, text, json, runTest)
    return { type: c.type, label: c.label, required: c.required !== false, ok: r.ok, ...(r.ok ? {} : { detail: r.detail }) }
  })
  const okCount = checks.filter(c => c.ok).length
  const score = checks.length ? Math.round((okCount / checks.length) * 1000) / 1000 : 0
  const passed = checks.every(c => c.ok || !c.required) && score >= caseDef.min_score
  return { passed, score, checks }
}
