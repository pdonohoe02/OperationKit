# Asking for a credential in chat: `request_secret`

obj 902617. For bot authors and anyone writing a card worker prompt.

When a bot or a card worker needs an API token, a key, a password or a login, it calls `request_secret`. The person sees a secure form right in the chat, types the value there, and the value goes from their browser straight into the encrypted secrets store for that workspace. The bot never sees the value. It only learns "saved as NAME" and how to use it.

**Never ask the person to paste a credential as a message.** If they do it anyway, the server cuts it out before anything is stored or shown to the model (see "Pasted keys" below).

## When to call it

- You need a credential to do the work and it is not already in your environment or your secrets tool.
- A saved credential stopped working (it was rotated or revoked): ask again with the same name. The form says **Replace**.
- You need a login for a site with no API: use `kind: "login"`.

Do not call it to "check" whether a secret exists, and do not call it again while the form for the same name is still open (the same form comes back).

## From a chat bot

Every bot has the tool in any turn that acts for a person in a workspace: a chat turn, a follow-up, a card wake and a bot-to-bot wake (all turns get the same tools). The form always lands in that person's chat with the bot, where only they can fill it. It is not offered in a chat with no workspace.

```json
{ "name": "APIFY_API_TOKEN", "label": "Apify API token", "description": "Settings → Integrations in the Apify console.", "kind": "token" }
```

| Argument | Meaning |
|---|---|
| `name` | UPPER_SNAKE store name, 2-64 characters. |
| `label` | Heading on the form (defaults to the name). |
| `description` | One or two sentences: what it is for and where the person finds it. |
| `kind` | `token` (default): one masked field, saved as `NAME`. `login`: a small form; each field is saved as `NAME_<FIELD>`. |
| `fields` | `login` only, optional. Default: URL, username or email, password, TOTP seed, notes. Or your own: `[{"key":"USERNAME","label":"Username"},{"key":"PASSWORD","label":"Password","sensitive":true}]`. At most 6, at least one masked. |

The tool never takes a value; a call that passes `value` is refused. It returns the request id and the store names. Tell the person the form is below, then wait. When they save it you see a line "Saved NAME to the secrets store (workspace:…)". If they close it you see that too.

## From a card worker

Same fields, through the card's own session token:

```bash
curl -s -X POST http://localhost:3002/api/objectives/$ID/request-secret -H "X-CC-Session-Token: $CC_SESSION_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"ACME_PORTAL","reason":"Download the monthly invoices","kind":"login","label":"Acme portal login"}'
```

The card shows "Needs secret" and the form appears in the card chat. When the owner saves it the worker is restarted with a message naming every saved field.

## Using the secret afterwards

The value is resolved on the server when it is used, never printed:

- In a card session it is an environment variable: `$APIFY_API_TOKEN`, `$ACME_PORTAL_PASSWORD`. A value saved after the session started is usable at once through the secrets broker as `{{secret:NAME}}`, and is in the environment after the next restart.
- A chat bot uses it with its secrets tool as `{{secret:NAME}}`, when the bot has secret access in that workspace (bot settings → Secret access). Saving a secret does not grant a bot access by itself.

Never echo a value back, write it into a file, a card, a note or a message.

## What the person sees

- The bot's label and help text, one masked field (or the login fields), a show/hide eye on every masked field, **Save** and **Cancel**, and where it will be saved ("growth secrets"; **Change** picks "Only me in growth" or, for an admin, every workspace).
- After Save: "Saved NAME ••••abcd to growth secrets" (the last 4 characters only for a value of 16+ characters, dots otherwise; a login shows the number of fields), with **Replace** and **Delete**.
- The chat history keeps no value. The same form shows in the iPhone app, which runs this web app.

## Who can save

Only the person whose chat it is, signed in to the web app (a browser cookie). An agent key, a Bearer token, a card session token, another person (an admin included) and a scope the person cannot write in Settings → Secrets are refused. A card's form is filled by the card owner or an admin, as before.

## Pasted keys

If someone types or pastes a key into the message box anyway:

1. The box notices (common prefixes such as `sk-`, `ghp_`, `xox…`, `AKIA`, `AIza`, a JWT, or one long random string) and offers **Save securely**: the key is saved without sending anything, and the draft keeps `[REDACTED:NAME]` in its place.
2. If it is sent anyway, the server cuts every key-like value out of the message before it is stored, queued, logged or shown to the model, and puts a form under it to save the key properly. The value itself is dropped. Git SHAs, UUIDs, URLs and branch names are left alone.

## Code

- Contract: `app/shared/secret-entry.ts` (`normalizeSecretEntry`, store names, masked tail).
- Bot chat: `app/server/src/services/agent-chat/chat-secret-requests.ts` (tool, store writes, `redactChatPaste`), routes `app/server/src/routes/agent-chat-secret-requests.ts`, table `agent_chat_secret_requests` (no value column), paste backstop in `POST /api/agent-chat/agents/:slug/messages`.
- Card worker: `routes/objective-needs-secret.ts` + `services/secret-requests.ts`.
- UI: `client/src/components/agent-chat/ChatSecretRequest.tsx`, `PasteSecretGuard.tsx`, card chat `session-viewer/ChatSecretRequest.tsx`, inputs `session-viewer/SecretFields.tsx`.
- Kill switch for the chat tool: `settings.chat_secret_requests_enabled='0'` (paste redaction keeps running).
- Tests: `routes/agent-chat-secret-requests.test.ts`, `routes/secret-requests.test.ts` (section 9), `shared/secret-entry.test.ts`, client `agent-chat/ChatSecretRequest.test.tsx`.
