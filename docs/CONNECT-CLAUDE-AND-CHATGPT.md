# Add Operation Kit as a connector in Claude or ChatGPT

The "add custom connector" screens in claude.ai and ChatGPT do not take a pasted key. They
connect with a sign-in instead. Operation Kit supports that sign-in (OAuth), so you paste one
address, sign in once with your normal Operation Kit login, and pick what the app may do.

The app then works with your board as you: list and search cards, create cards, start work,
read the knowledge base, and so on, limited to the workspaces and permissions you approve.

## Before you start (an admin does this once)

1. Sign in to Operation Kit as an admin.
2. Open **Settings → API & MCP → Connected apps**.
3. Turn on **Let hosted AI apps sign in (MCP OAuth)**. It is off on every new install. If the
   switch is greyed out with "Set this install's public URL first", the server needs its public
   address (`CC_PUBLIC_URL` or `OK_DOMAIN`) before apps can sign in.
4. Copy the **Connector URL** shown under the switch. It looks like
   `https://ops.example-company.com/api/mcp`.
5. **Cloudflare Access installs only:** the sign-in addresses must be reachable by Claude and
   ChatGPT. Until the setup script can add this (card #902611), add an Access bypass by hand for
   `/.well-known/oauth-*`, `/oauth/register`, `/oauth/token`, `/oauth/revoke` and `/api/mcp`. Keep
   `/oauth/authorize` behind Access. Details: "Cloudflare Access" in
   [MCP OAuth](wiki/MCP-OAuth.md#cloudflare-access-client-installs).

The **Allowed sign-in return addresses** box lists the exact addresses an app may send you back
to after sign-in. The default covers both apps:

- `https://claude.ai/api/mcp/auth_callback`
- `https://claude.com/api/mcp/auth_callback`
- `https://chatgpt.com/connector_platform_oauth_redirect`

Leave it alone unless you connect a different hosted app; then add that app's exact callback
address (another page on the same site is not accepted).

## Claude (claude.ai or the Claude desktop app)

1. Open **Settings → Connectors** (on a Team or Enterprise plan an owner adds it under
   **Admin settings → Connectors**).
2. Choose **Add custom connector**.
3. Name it `Operation Kit` and paste the Connector URL. Leave the OAuth client ID and secret
   empty: Claude registers itself.
4. Choose **Add**, then **Connect**. Claude opens your Operation Kit sign-in page.
5. Sign in the usual way (password, email link or Google, whichever your install uses).
6. On the **Allow access** screen, tick the workspaces and the permissions, then **Allow**.
   You are sent back to Claude and the connector shows as connected.

## ChatGPT

1. Open **Settings → Apps & Connectors** and turn on **Developer mode** under
   **Advanced settings** if your plan requires it.
2. Choose **Create** (or **Add custom connector**).
3. Name it `Operation Kit`, paste the Connector URL and pick **OAuth** as the authentication.
   Leave client ID and secret empty.
4. Choose **Create**, then **Connect**, and sign in to Operation Kit.
5. On the **Allow access** screen, tick the workspaces and the permissions, then **Allow**.

## What the app can and cannot do

- It acts as **you** and never more: only workspaces you belong to, only the permissions you
  ticked. If you leave a workspace, the app loses it at once.
- "Mark cards done" and "Delete cards" are never ticked for you; tick them only if you want that.
- It cannot answer decisions in Needs you, change how bots run, or use the install's secrets in
  requests. Those need a named agent key.
- It cannot use your connected accounts (Google, GitHub) or anything in Settings.

## Disconnect an app

**Settings → API & MCP → Connected apps** lists every app you connected, what it may do and when
it was last used. **Disconnect** ends it at once: its next call is refused. To use it again,
connect it from the app and approve it again.

An admin turning the switch off stops every connected app straight away; they work again when it
is turned back on.

## Troubleshooting

| What you see | What it means |
| --- | --- |
| Claude or ChatGPT says it could not find a sign-in method | The switch is off, or (Cloudflare installs) the sign-in addresses are still behind Cloudflare. |
| "Sign-in for hosted AI apps is turned off" on the Allow screen | Ask an admin to turn the switch on. |
| "redirect_uri does not match" or the app says registration failed | The app's return address is not exactly one on the **Allowed sign-in return addresses** list. |
| Sign-in says it is unavailable until the install has a public URL | An admin sets the server's public address (`CC_PUBLIC_URL` or `OK_DOMAIN`). |
| The app worked, then stops with "unauthorized" | You or an admin disconnected it, or the switch was turned off. Connect again. |

Technical reference (endpoints, token lifetimes, security model): [MCP OAuth](wiki/MCP-OAuth.md).
For apps that can send a header (Claude Code, Cursor, the APIs), an agent key is still the simplest
way in: [Connect your agent](CONNECT-YOUR-AGENT.md).
