/**
 * obj 902656 — apply the decision rules to the open-decision pile.
 *
 *   tsx src/scripts/decision-cleanup.ts                 # dry run: what would be withdrawn
 *   tsx src/scripts/decision-cleanup.ts --apply         # withdraw them (logged default on each card)
 *   tsx src/scripts/decision-cleanup.ts --workspace operationkit [--apply]
 *
 * Same rules as the one-time boot pass (services/decision-cleanup.ts). Never
 * answers a decision as the person, never picks an option on a money, legal,
 * sign-in, destructive or deploy ask.
 */
import { getDb } from '../db/index.js'
import { cleanupOpenDecisions, cleanupSummaryLines } from '../services/decision-cleanup.js'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const wsAt = args.indexOf('--workspace')
const workspace = wsAt >= 0 ? args[wsAt + 1] ?? null : null
const report = cleanupOpenDecisions(getDb(), { dryRun: !apply, workspace })
for (const line of cleanupSummaryLines(report)) console.log(line)
