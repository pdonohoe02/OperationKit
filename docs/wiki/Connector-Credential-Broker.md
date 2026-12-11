# Connector credential broker — GitHub and Google stay on the host (obj 901743)

Public issue #136 pointed out that the README says GitHub and Google Workspace
credentials are stored encrypted and never shown to agents, while `buildSpawnEnv`
decrypted the owner's GitHub PAT and Google refresh token / OAuth client and put
them in the spawned agent's process env (Claude Code, Codex or Grok). That is no
longer the case.

## What a session holds now

| Before | Now |
|---|---|
| `GH_TOKEN`, `GITHUB_TOKEN` (the owner's PAT, or a Secrets-store copy) | `CC_GITHUB_BROKER=1` + the git identity (`GIT_AUTHOR_*`) |
| `GOOGLE_REFRESH_TOKEN`, `GOOGLE_OAUTH_CLIENT_ID/SECRET`, a creds dir with the refresh token in it | `GOOGLE_WORKSPACE_CONNECTION=user`, `USER_GOOGLE_EMAIL`, `CC_GOOGLE_BROKER=1`; the creds dir is always empty |
| `CC_MCP_TOKEN_<id>` per workspace MCP server | nothing; the server's MCP config points at the relay |

The only credential a session has is its own `CC_SESSION_TOKEN`: card-scoped,
expiring, and refused once the card ends, moves workspace or changes owner.

The list of withheld names is `lib/connector-credential-env.ts`. Three layers use it:
`buildSpawnEnv` deletes them whatever their source, `spawnInTmux` strips them again
and the tmux wrapper `unset`s copies inherited from the tmux server env, and the jail
`--env-file` filter (`JAIL_FORBIDDEN_ENV` + the `CC_MCP_TOKEN_` prefix) drops them.
The tmux wrapper script is `0700`, owned by `ccuser` (it was `0777`).

## The broker: `/api/session-broker`

`routes/session-broker.ts`, logic in `services/connector-broker.ts`. Auth is the
`X-CC-Session-Token` header only, and only from an on-box caller (loopback, the docker
bridge gateway or the jail network, with no forwarding headers): a token that leaks into
a transcript does not work through the public proxy. Every request re-reads the live card.

- **GitHub** (no raw token since obj 901943). The broker never returns a GitHub
  credential to a session. `GET /github/git-credential` and `GET /github/token`, which
  used to return the owner's PAT, now answer `410 github_token_not_issued`.
  - `GET|POST /github/git/<owner>/<repo>.git/{info/refs,git-upload-pack,git-receive-pack}`
    is a git smart-HTTP **relay**. The session authenticates with its own session token
    (Basic, user `cc-session`); the broker adds the credential on the host and streams
    the request to github.com for that one repo. LFS, dumb HTTP and every other path are
    refused. GitHub's own 401 becomes a 403 with no challenge.
  - `POST /github/gh` runs **gh on the host**: an allowlist of repo-scoped subcommands
    (`pr view|list|checks|diff|create|comment|edit|ready|close|reopen|review|merge`,
    `issue view|list|create|comment|edit|close|reopen`, `run list|view|rerun|cancel`,
    `workflow list|view`, `repo view`, `release list|view`, `label list`, and
    `gh api repos/<this repo>/…`), pinned with `GH_REPO`, in an empty temp HOME with a
    minimal env. Refused before anything runs: `gh auth`, `extension`, `alias`, `secret`,
    `gist`, `search`, `api graphql`, `api` outside `repos/<this repo>/`, another repo's
    URL, `--hostname`, `--web`, `pr merge --admin`, host file reads (`--body-file`, `-F`/`-T`
    on pr/issue, `--template` on create, `gh api -F k=@file`, `--input`).
    Only stdout, stderr and the exit code come back, with the credential scrubbed out.
  - A read-only (AI reviewer) session token gets no push and only the read subcommands.

  Both re-check the repo (linked to the card's own workspace, Settings → Workspaces →
  repos; the free-text `project` does not widen it) and the owner's connector rules
  (agent-key list, Who can use it, delegated-card opt-in, scoped-bot pack) on each call,
  and audit it. A Settings → Secrets `GH_TOKEN` still overrides the connection, on the
  host only.
- **Google** — `POST /google/mcp`, a stateless MCP server registered as the session's
  `google-workspace` server. Tools: `gmail_list_inbox`, `gmail_read_message`,
  `gmail_create_draft`, `calendar_list_events`. The card's mode is enforced before any
  Google request: `drafts_only` (scoped bots that say so) lists and runs only
  `gmail_create_draft`; everyone else is `read_and_drafts`. A read-only (AI reviewer) session gets no Google
  tools. No send, no event insert. A JSON-RPC batch is capped at 20 messages.
  Mail and calendar text comes back inside an untrusted-content frame (boundary 19).
  **Mode `search_and_read_only` (obj 902821):** Gmail query search and thread read and
  nothing else: `gmail_search` (the query goes to Gmail as written: `after:`, `before:`,
  `from:`, `to:`, `newer_than:`, free text, `OR`, quoted phrases), `gmail_read_thread`
  (every message's headers and plain-text body; HTML-only mail is stripped on the server)
  and `gmail_read_message`. No draft tool, no Calendar, Drive, Docs, Sheets, Slides or
  Forms. Every other call (send, delete, trash, label, archive, settings, a draft) is
  refused by name at dispatch with `GMAIL_READ_ONLY`, before any Google request, and the
  Gmail client used for the two tools passes only a `GET` on `messages` / `threads`. A
  card gets the mode only when its bot's pack has `gmailSearchRead` (a code constant;
  today `example-client-success` only), the pack is `drafts_only`, and a grant names that
  bot, the card's workspace and ONE mailbox that is the card owner's connected address.
  Grants are data: settings row `google_search_read_grants` or env
  `CC_GOOGLE_SEARCH_READ_GRANTS`, a JSON array of `{"bot","workspace","mailbox"}`; unset
  or malformed = no grant. No table, no migration, no new OAuth scope. While a grant
  applies that bot has no draft tool in that workspace; removing it restores
  `drafts_only`. The two search tools exist in no other mode. Code:
  `services/google-search-read-grants.ts`.
- **Workspace MCP** — `POST|DELETE /mcp/:slug` relays to a server connected in the
  card's workspace and adds its token on the host. `GET` is 405 (no SSE stream through
  the relay). Legacy-SSE servers cannot be relayed and are not offered to sessions.

## Inside the session

`services/connector-broker-shims.ts` writes two static scripts (no secret in either):
in tmux mode to `/tmp/cc-scripts/cc-broker-bin/`, in jail mode to the jail HOME
(`~/.cc/cc-broker-bin/`).

- `git-credential-cc`, wired with env-scoped git config:
  `credential.https://github.com.helper` reset, `url.<broker>/github/git/.insteadOf`
  for `https://github.com/`, `git@github.com:` and `ssh://git@github.com/`, and
  `credential.<broker origin>.helper = !sh …/git-credential-cc`. The helper answers only
  for the broker origin, with the session's own `CC_SESSION_TOKEN`. It makes no network
  call and never sees a GitHub credential.
- `gh`, first on `PATH`. It sends its argv, the repo in play (`-R`, `GH_REPO`, else
  `remote.origin.url` from git config) and the current branch to `/github/gh` and replays
  the answer. `--body-file F` (and `-F F` on pr/issue) is read here and sent inline.
  `pr create` with no `--head` gets the current branch, and `pr view|checks|…` with no PR
  named gets the branch too, because the host has no checkout. `CC_GH_BROKER=0 gh …`
  runs the local gh with no credential (an install bot login, if there is one).

## Behaviour changes

- A card's session can push and open PRs only for repos linked to its workspace. Any
  other GitHub repo (public too, since every github.com URL goes through the relay) gets
  a clear refusal. A gh refusal prints the reason and exits 1; there is no silent fallback.
- `git remote -v` shows the broker URL (the insteadOf rewrite); `git config
  remote.origin.url` still shows github.com.
- gh commands outside the allowlist (`gh auth`, `gh repo clone`, `gh pr checkout`,
  `gh api graphql`, `gh search`, `gh gist`, …) are refused. Use git for clones and
  checkouts, and REST under `repos/<this repo>/` for API calls. `--fill` is refused
  (no checkout on the host): pass `--title` and `--body`.
- A session that started before this change keeps its old wrappers until it restarts;
  they get a `410` and no credential.
- Tools that read `GH_TOKEN` directly (GitHub Packages `.npmrc`, octokit scripts, a
  GitHub MCP server) no longer find it, and a project's own `GOOGLE_OAUTH_CLIENT_*`
  secret is not exported to sessions either.
- Sessions no longer run the local `workspace-mcp` with the owner's grant. Gmail
  read and drafts plus Calendar read go through the broker; Drive, Docs, Sheets and
  sending mail are not offered to sessions until the broker grows a tool for them.
- Jailed sessions get Google and workspace MCP servers (they had neither before,
  because the old configs lived on host paths the jail cannot see).

## Residual risk

There is no GitHub App, so the credential the HOST uses is still the owner's PAT. A
session can act on its card's linked repos (git, and the gh allowlist) with the owner's
rights while the card is live. It can no longer read the PAT, take it elsewhere, or use it
on another repo, on GraphQL or on a non-repo endpoint. A GitHub App installation token
(`contents` + `pull_requests`, one repo, one hour) would narrow the host-side grant too.

## Tests

`routes/session-broker.test.ts` (auth, retired token routes, git relay, gh on the host,
repo scope, connector rules, reviewer read-only, Google mode, MCP relay, and real `git
ls-remote` through the shims and the router with nothing git sees holding the token),
`services/github-broker-relay.test.ts` (git endpoint parser, gh allowlist, host runner
env + scrub), `services/connector-broker-shims.test.ts` (real git over the relay and the
`gh` wrapper against a fake broker), `session-spawn-env.test.ts` and
`session-jail.test.ts` (no credential name or value in the env or the jail env file),
`session-jail-wiring.test.ts` (wrapper `0700`, the unset line, shims wired),
`workspace-mcp-servers.test.ts` (relay descriptor) and section O of
`untrusted-boundaries.test.ts`.
