// obj 902832 (L-27 C3 option A): the fail-closed "was this session read-only?" check.
import { describe, it, expect } from 'vitest'
import { classifyTranscriptReadOnly, shellCommandRefusal, toolCallRefusal } from './readonly-transcript.js'

const tool = (name: string, input: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
const END = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done. The audit is in ARTIFACT.md.' })
const INIT = JSON.stringify({ type: 'system', subtype: 'init' })
const lines = (...l: string[]) => [INIT, ...l, END]

describe('shell commands', () => {
  it.each([
    'ls -la /workspace/app && cat README.md | head -40',
    'grep -rn "loops" app/server/src | wc -l',
    'git log --oneline -5; git status --porcelain; git diff main...HEAD --stat',
    'gh pr view 1179 --json state,mergedAt',
    'gh api repos/your-org/operationkit/pulls/1179',
    'curl -s http://localhost:3002/api/internal/objectives/12/loop -H "X-CC-Session-Token: $CC_SESSION_TOKEN"',
    'curl -sG "http://localhost:3002/api/docs/search" -H "$H" --data-urlencode \'q=loops\'',
    'curl -s -X PUT "http://localhost:3002/api/internal/objectives/12/memory/file" -H "$H" -H \'Content-Type: application/json\' --data-binary @-',
    'curl -s https://example.com/docs/page.html -o /tmp/page.html',
    'node /workspace/scripts/cc-live.mjs progress 12 --step 1 --of 3 --label "reading"',
    'sed -n 1,80p app/shared/loops.ts',
    'find app -name "*.ts" -newer package.json | sort | head',
    'mkdir -p ~/cc-memory/live && echo done > /tmp/x.txt',
  ])('reads only: %s', cmd => {
    expect(shellCommandRefusal(cmd)).toBeNull()
  })

  it.each([
    ['git push -u origin my-branch', /git push/],
    ['git commit -am "x"', /git commit/],
    ['gh pr create --title x', /gh pr create/],
    ['gh pr merge 12 --squash', /gh pr merge/],
    ['gh api -X POST repos/a/b/issues -f title=x', /plain GET/],
    ['curl -s -X POST https://api.vendor.com/v1/send -d \'{"to":"a"}\'', /plain GET/],
    ['curl -s https://api.apify.com/v2/acts -H "Authorization: Bearer $APIFY_API_TOKEN"', /APIFY_API_TOKEN/],
    ['curl -s -X POST http://localhost:3002/api/secrets-broker/http -H "$H" -d \'{}\'', /control-plane call/],
    ['curl -s -X POST http://localhost:3002/api/internal/objectives -H "$H" -d \'[]\'', /control-plane write/],
    ['rm -rf /workspace/app', /shell command rm/],
    ['python3 scrape.py', /run other code/],
    ['npm run deploy', /run other code/],
    ['bash scripts/self-deploy.sh backend', /run other code/],
    ['node scripts/send-all.js', /script file/],
    ['node -e "fetch(\'https://x.test\', {method: \'POST\'})"', /more than read/],
    ['echo `whoami`', /backticks/],
    ['cat x | xargs rm', /run other code/],
    ['sed -i s/a/b/ file.ts', /sed -i/],
    ['find . -name "*.log" -delete', /find that runs or deletes/],
    ['echo secret > /home/operator/projects/app/x', /writes/],
    ['sleep 600 &', /background job/],
    ['supabase db push', /shell command supabase/],
    ['env', /shell command env/],
  ])('cannot prove read-only: %s', (cmd, why) => {
    expect(shellCommandRefusal(cmd)).toMatch(why)
  })
})

describe('tool calls', () => {
  it('read tools and Google read tools pass; writes and sends do not', () => {
    expect(toolCallRefusal('Read', { file_path: '/home/operator/projects/x/a.ts' })).toBeNull()
    expect(toolCallRefusal('mcp__google-workspace__gmail_read_message', { id: 'm1' })).toBeNull()
    expect(toolCallRefusal('mcp__google-workspace__gmail_create_draft', {})).toMatch(/gmail_create_draft/)
    expect(toolCallRefusal('mcp__google-workspace__sheets_append_rows', {})).toMatch(/sheets_append_rows/)
    expect(toolCallRefusal('mcp__playwright__browser_click', {})).toMatch(/browser_click/)
    expect(toolCallRefusal('SomeNewTool', {})).toMatch(/SomeNewTool/)
  })
  it('a file write is fine only inside the sandbox', () => {
    expect(toolCallRefusal('Write', { file_path: '/home/jailuser/cc-memory/ARTIFACT.md' })).toBeNull()
    expect(toolCallRefusal('Write', { file_path: '/workspace/decision.md' })).toBeNull()
    expect(toolCallRefusal('Edit', { file_path: '/home/operator/projects/app/src/index.ts' })).toMatch(/outside its sandbox/)
    expect(toolCallRefusal('Write', { file_path: '/tmp/../etc/passwd' })).toMatch(/outside its sandbox/)
  })
  it('a sub-agent is "cannot tell"', () => {
    expect(toolCallRefusal('Agent', { prompt: 'look around' })).toMatch(/sub-agent/)
  })
})

describe('whole transcripts', () => {
  it('a read-only audit session is read-only', () => {
    const v = classifyTranscriptReadOnly(lines(
      tool('Grep', { pattern: 'loops' }),
      tool('Bash', { command: 'git log --oneline -3' }),
      tool('Write', { file_path: '/home/jailuser/cc-memory/ARTIFACT.md', content: '# Audit' }),
    ))
    expect(v).toEqual({ readOnly: true, reasons: [], toolCalls: 3 })
  })
  it('one push anywhere makes it not read-only, with the reason', () => {
    const v = classifyTranscriptReadOnly(lines(tool('Read', { file_path: '/workspace/a' }), tool('Bash', { command: 'git push' })))
    expect(v.readOnly).toBe(false)
    expect(v.reasons[0]).toMatch(/git push/)
  })
  it('fails closed: empty, unreadable, another engine, or no clean end', () => {
    expect(classifyTranscriptReadOnly([]).readOnly).toBe(false)
    expect(classifyTranscriptReadOnly(['not json', '{broken']).readOnly).toBe(false)
    expect(classifyTranscriptReadOnly([INIT, tool('Read', { file_path: '/workspace/a' })]).reasons).toContain('the session did not end cleanly')
    const agy = JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command' } })
    expect(classifyTranscriptReadOnly([agy, END]).readOnly).toBe(false)
    const errored = JSON.stringify({ type: 'result', subtype: 'error', is_error: true })
    expect(classifyTranscriptReadOnly([INIT, errored]).readOnly).toBe(false)
  })
})
