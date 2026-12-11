#!/usr/bin/env tsx
/**
 * One-off / repeatable operator CLI to grant "all current + future workspace secrets"
 * to every bot in a single workspace (obj 902736).
 *
 * Strictly scoped to ONE workspace (--workspace, default: your-org). Never touches
 * secrets or bots outside that workspace and never prints a secret value (names only).
 *
 * Usage:
 *   npx tsx src/scripts/backfill-bot-secret-access.ts --workspace your-org [--mode write|read] [--dry-run]
 */
import { initDb } from '../db/index.js'
import { loadChatAgents } from '../services/agent-chat/agent-defs.js'
import { allBotConfigs, applyBotConfig } from '../services/agent-chat/bot-config.js'
import {
  grantAllWorkspaceSecrets,
  workspaceSecretAccessOverview,
  type AllSecretsMode,
} from '../services/agent-chat/bot-secret-access.js'
import { botGrantedWorkspace } from '../services/agent-chat/bot-workspaces.js'

function parseArgs(argv: string[]) {
  let workspace = 'your-org'
  let mode: AllSecretsMode = 'write'
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--workspace' && argv[i + 1]) workspace = argv[++i]!
    else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i]!
      if (m !== 'read' && m !== 'write') throw new Error(`Invalid --mode '${m}' (expected 'read' or 'write')`)
      mode = m
    } else if (a === '--dry-run') dryRun = true
  }
  return { workspace, mode, dryRun }
}

function main() {
  const { workspace, mode, dryRun } = parseArgs(process.argv.slice(2))
  initDb()
  const cfgs = allBotConfigs()
  const allAgents = loadChatAgents().agents.map(a => applyBotConfig(a, cfgs.get(a.slug)))
  const targetAgents = allAgents.filter(a => botGrantedWorkspace(a.slug, workspace))
  if (dryRun) {
    const overview = workspaceSecretAccessOverview(workspace, targetAgents)
    console.log(JSON.stringify({ dry_run: true, workspace, mode, overview }, null, 2))
    return
  }
  const result = grantAllWorkspaceSecrets(
    workspace,
    targetAgents,
    { id: null, username: 'cli:backfill-bot-secret-access' },
    { mode, source: 'cli', confirmKnownHosts: true },
  )
  console.log(JSON.stringify({ dry_run: false, result }, null, 2))
}

main()
