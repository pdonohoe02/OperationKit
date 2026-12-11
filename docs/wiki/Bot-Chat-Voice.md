# Bot chat voice: dictation and Read replies aloud (obj 901870)

The bot chat composer can take dictation, and a bot's replies can be read aloud. Both use what the browser already
has: no new vendor, no new secret, no cost.

## What the person sees

- **Mic button** beside Send in the bot chat composer (desktop and phone). Tap it and speak; the words still being
  heard show in a "Listening: …" line, and each finished phrase goes into the box. Tap the mic again to stop. The text
  can be edited before Send; nothing is ever sent by voice alone.
- **Read replies aloud** (speaker button in the chat header, remembered per device). When on, each NEW bot answer in
  the open conversation is read with the device's own voice, as plain words (no code, no link addresses, at most about
  1,200 characters, then "The rest is on screen."). History is never read. Tapping the mic or sending stops it
  (barge-in by tap).
- A dictated draft shows "Dictated: check the words, then Send. Voice can't approve payments, credentials, DNS or
  Access changes, or a deploy." (hidden on a phone while the keyboard is up, so the conversation keeps the room).

## Voice is not a bypass

A message with dictated words is sent with `input: 'voice'` and stored with `meta.input = 'voice'`. Two server walls,
both in `app/server/src/lib/voice-input.ts`:

1. **The message.** `POST /api/agent-chat/agents/:slug/messages` refuses a dictated message that names a hard stop:
   move money / payment details, revoke / replace / mint a credential or widen a scope, Cloudflare DNS or Access, a
   deploy. `409 {code: 'voice_hard_stop', hard_stop}`; nothing is stored or run. The classifier is the Running work
   one (`commandHardStop`, `lib/session-command-hard-stops.ts`), cautious on purpose ("update the DNS docs" is refused
   too). The person clears the box and types it.
2. **The turn.** A turn that delivers any dictated message (`ToolContext.voiceTurn`) cannot run `cloudflare_access`,
   `cloudflare_dns`, `cloudflare_run`, `dev_deploy` or `deploy_on_owner_word` (`VOICE_REFUSED_TOOLS`, checked first in
   `runChatTool`). This catches the short spoken "yes, do it" after the bot asked, which no word list can.

A handed-back draft stays dictated, so pressing Send again does not turn it into typing; only emptying the box does.
Every existing approval path (decisions, delegation grants, Deploy on your word, a person on GitHub) is unchanged.
`input` is the client's own statement: it marks the honest path, it is not identity. The approval rules that need
identity (owner browser stamp, grants) are unchanged and still apply to typed messages.

## Where it works

| Platform | Dictation (mic button) | Read replies aloud |
|---|---|---|
| Chrome / Edge, desktop | Yes. Audio goes to the browser's speech service (Google for Chrome). Needs a connection. | Yes |
| Safari, macOS | Yes (Safari 14.5+, Siri/Dictation on) | Yes |
| Phone, iPhone Duo, iPad, installed PWA / iOS app | Hidden (`(pointer: coarse), (max-width: 1023px)`, obj 902702). Mobile Web Speech / WKWebView showed a dead recording state without transcribing; use the keyboard's own mic key or OS dictation (e.g. Whisper Flow). | Yes; the first reply after loading may need one tap anywhere (iOS needs a user gesture before audio) |
| Firefox (desktop and Android) | No: no speech recognition API, so the mic button is hidden. The keyboard's mic key still works. | Yes |

When the browser has no recognition API the mic is simply not shown. Errors are a plain line under the box.

## The microphone permission (obj 902645)

The app sends `Permissions-Policy: camera=(), microphone=(self), geolocation=()` (`PERMISSIONS_POLICY` in
`server/src/middleware/security-headers.ts`, and the same value in the main block of `config/caddy/Caddyfile`). The
microphone is allowed for the app's own origin only: no third-party origin is listed, so an embedded frame never gets
it, and the design-frame proxy (third-party HTML on our origin) keeps `microphone=()`.

Until obj 902645 the header was `microphone=()`. With that value the browser refuses speech recognition with
`not-allowed` and never shows a permission prompt, and the site settings menu offers nothing to allow, so the old
"microphone is blocked, allow it in your browser settings" line could not be acted on. If the mic ever stops prompting
again, read the header the browser really gets (DevTools → Network → the page → Response headers): a proxy in front
of the app can add or replace it.

The error line now names the cause (`dictationErrorMessage` + `micBlockedByPolicy` in `client/src/lib/voice.ts`):

| What happened | How it is detected | What the person reads |
|---|---|---|
| The site's own policy blocks the mic (our bug) | `not-allowed` / `service-not-allowed` and the page policy says the microphone is off (`document.featurePolicy`, Chromium only) | A fault on our side; tell the admin. Never "change your browser settings". |
| The person, the browser or the operating system denied it | `not-allowed` otherwise | Where to allow it: the site settings icon in the address bar, and on a Mac System Settings → Privacy & Security → Microphone for the browser. |
| No microphone | `audio-capture` | No microphone was found; plug one in or pick one in sound settings. |
| Speech service switched off | `service-not-allowed` | The browser's speech service is not available (Siri and Dictation, another browser, or the keyboard mic key). |
| Speech service unreachable | `network` | The browser could not reach its speech service; check the connection. |

Safari and Firefox have no policy API, so a policy block there reads as "denied"; the header test is what keeps that
from happening.

## Phase 2

Shipped here: the first slice (read new replies aloud + tap barge-in). Not built: a hands-free loop (voice activity
detection, auto-send on silence, sub-1s interruption while the bot speaks). That needs either a browser-only
silence-timer loop or a realtime speech provider, and a provider with a cost needs an owner decision. Filed as card
**#902259** (not started).

## Code

- Client: `client/src/lib/voice.ts` (pure rules), `client/src/hooks/useDictation.ts`,
  `client/src/hooks/useSpokenReplies.ts`, the composer in `client/src/components/agent-chat/AgentChatPage.tsx`.
- Server: `server/src/lib/voice-input.ts`, the messages route in `server/src/routes/agent-chat.ts`, `voiceTurn` in
  `services/agent-chat/engine.ts` and `tools.ts`. Shared constants: `shared/voice-input.ts`.
- Tests: `server/src/routes/agent-chat.voice.test.ts`, `server/src/middleware/security-headers.test.ts`, `client/src/lib/voice.test.ts`,
  `client/src/components/agent-chat/AgentChatPage.voice.test.tsx`. Screenshots: `tests/smoke/bot-chat-dictation/`.
