# Home Screen app: stay an app on iPhone behind Cloudflare Access (obj 902333)

## The problem

A web app added to the iPhone Home Screen runs as its own small app, with its own
cookie jar. iOS leaves that app (it opens Safari) on any navigation to another
origin. Cloudflare Access signs people in on `<team>.cloudflareaccess.com`, so
every launch with no Access session, or an expired one, sent the app off-origin and
it became a Safari tab. On top of that the manifest and touch icon sat behind the
same sign-in, so iOS often read the Access login page while adding the icon and
saved a plain Safari bookmark.

## What changed

| Piece | Where |
|---|---|
| Public install metadata: the manifest, `apple-touch-icon`, `favicon` and `app-icon/*` are on the Cloudflare key-auth bypass list, so iOS reads them with no cookie | `install/api-bypass-paths.conf` |
| Manifest `start_url` is `/api/pwa/start` (same origin; `id` stays `/`, `scope` `/`, `display` `standalone`) | `routes/branding.ts` `brandManifest` |
| A **pass** per phone: an httpOnly cookie scoped to `/api/pwa`, sha256 in `home_screen_app_passes`, 90 days idle, renewed on use | `services/home-screen-app.ts` |
| `/api/pwa/*` (PUBLIC, bypassed): `GET /start` (+ `?next=/path`: only a lookup key into the app page table, `services/home-screen-start-target.ts`; unknown → `/`), `POST /pair`, `POST /refresh`, `POST /signout` | `routes/home-screen-app.ts` |
| `/api/home-screen-app/*` (signed in, behind Access, on the never-bypass list): `GET /passes`, `POST /code`, `POST /this-device`, `DELETE /passes/:id` | same file |
| `viewport-fit=cover` + safe-area padding on the shell, both top bars, the bottom bar and the sign-in card | `client/index.html`, `components/Layout.tsx`, `lib/safeArea.ts` |
| A running Home Screen app refreshes its Access session on this origin (launch, every 20 min, back to the foreground), enrols itself once signed in, reloads through `/api/pwa/start`, and signs out to the same-origin start page | `client/src/lib/homeScreenApp.ts`, `AuthContext.tsx` |
| Settings → **Phone app**: steps, a one-time code, the connected phones with Remove | `components/settings/SettingsPhoneApp.tsx` |

## How a launch works

1. The icon opens `/api/pwa/start`. Cloudflare lets it through (bypass list).
2. **With a pass:** the server trades the install's Access service token for a
   fresh `CF_Authorization` cookie on this host (it calls
   `/api/home-screen-app/access-probe`, a path Access really guards and can never
   bypass, with `CF-Access-Client-Id/Secret`; the token never leaves the server).
   Cloudflare does not always answer a service token with a Set-Cookie, so the
   probe hands back the `Cf-Access-Jwt-Assertion` Cloudflare forwarded for that very
   request (the same JWT the cookie would hold; expiry = its `exp`). It answers only
   to a one-time, 30-second nonce the server just minted, and only for an assertion
   that verifies for this app AND is the install's own service token (`common_name`
   = its client id); anything else is a 404, never logged, `no-store`
   (`lib/cf-access-probe.ts`, obj 902569). Access configured but no token either way
   = "Cloudflare did not reopen the sign-in just now", never a silent success. The
   card browser's `--sign-in` uses the same exchange. Then it renews the app session if it has under a day left, and redirects
   to `/` (or the `next` page). Same origin, so iOS stays in the app.
3. **No pass, Access session still live** (iOS copied Safari's cookies, or the
   session has not run out): redirect to `/`. The app then enrols itself
   (`POST /api/home-screen-app/this-device`) and never needs Cloudflare again.
4. **No pass, no session:** the same-origin **Connect this app** page. The person
   opens the site in Safari, signed in, goes to Settings → Phone app → Get a code,
   and types the code. That gives the phone its pass.
5. **Install not behind Access:** redirect to `/`; the app's own sign-in page is
   already on this origin and no pass is used.

Every redirect these routes send passes `sameOriginPath` (a path on this host,
never `//host`, a scheme or a backslash), and the tests assert no response ever
points at `cloudflareaccess.com`.

## Security

- **Two locks at enrolment.** A pass (by code or by `this-device`) is minted only
  for a request that carries BOTH an app session cookie AND a Cloudflare Access
  assertion for a person (an email). A session the pass itself reopened rides the
  service token's identity, which has no email, so a pass can never mint another.
  Agent keys, card tokens and card-browser sessions are refused.
- **The pass only reopens what its person already had.** It is scoped to
  `/api/pwa`, httpOnly, revocable in Settings → Phone app, gone with the user, and
  expires after 90 days unused. `POST /api/pwa/signout` (and the app's Log out)
  revokes it.
- **Pairing codes** are 8 characters from a 31-letter alphabet (~40 bits), single
  use, 10 minutes, one live code per person, sha256 only. Wrong guesses are capped
  at 5 per source and 30 install-wide per 10 minutes (429).
- **No HTML app is bypassed.** `/`, `/login`, `/theme-init.js`, every `/api` route
  outside the list, and `/api/home-screen-app` stay behind Access. The public
  branding paths are the name and icon anyone sees on the sign-in page.
- No service worker (unchanged from obj 901869): nothing can cache past an Access
  302 or serve stale code after a deploy.

## What an operator must have

- `OK_CF_ACCESS_TEAM` / `OK_CF_ACCESS_AUD` (written by `install/cloudflare.sh`).
- The Access **service token** the card browser already uses:
  `CARD_BROWSER_CF_ACCESS_CLIENT_ID` / `CARD_BROWSER_CF_ACCESS_CLIENT_SECRET`, with a
  Service Auth policy on the site's Access app. Without it a paired phone
  sees a plain message on this origin ("an admin needs to add its Access service
  token") instead of opening, and Settings → Phone app warns admins. One command
  sets it up (obj 902561), then `update.sh` recreates the app container so it
  reads the two values:
  ```bash
  sudo bash /opt/operationkit-src/install/cloudflare.sh service-auth --config /opt/operationkit-src/client.conf
  sudo bash /opt/operationkit-src/install/update.sh --config /opt/operationkit-src/client.conf
  ```
  `service-auth` creates the service token `ok-<CLIENT_SLUG>-phone-app` (one year)
  and the policy "Phone app / card browser service auth" (Service Auth, that token
  only, 30-minute session; never Bypass) on the site's Access app, and writes the
  two values into `secrets/stack.env` (mode 600) without printing them.
  `install/docker-compose.yml` passes them to the app container only. Re-running
  it changes nothing; `service-auth remove` takes it away again. The app
  refreshes every 20 minutes, so the 30-minute session is fine.
- Re-run the bypass step after deploy so Cloudflare learns the new paths:
  `sudo bash /opt/operationkit-src/install/cloudflare.sh api-bypass --config /opt/operationkit-src/client.conf`,
  then `install/verify.sh` (it now checks the manifest is readable with no sign-in).

## For the person with the phone

After this is deployed, **delete the old Home Screen icon and add it again from a
signed-in Safari tab** (Share → Add to Home Screen; keep "Open as Web App" on if
iOS shows it). An icon that was saved as a web page bookmark cannot be turned into
an app in place.

## Tests

- `server/src/routes/home-screen-app.test.ts`: the Connect page, pairing (once, 10
  minutes, rate limit, cross-site refused), the two-lock enrol rule, refresh,
  revoke, sign-out, idle expiry, `next`, and that no redirect leaves the origin.
- `server/src/lib/cf-access-probe.test.ts` + the obj 902569 block in
  `home-screen-app.test.ts`: probe nonce (missing / wrong / replayed / expired),
  bad signature / wrong AUD / person token = 404, the exchange fallback, and a
  phone getting `CF_Authorization` from pair → start / refresh with no Set-Cookie.
- `server/src/routes/branding.pwa.test.ts`: manifest fields.
- `client/src/pwa-standalone.test.tsx`: `viewport-fit=cover`, Home Screen metas,
  same-origin assets, safe-area use, and a fold → unfold → landscape → fold viewport
  sequence where the layout follows and no keyboard is invented.
- `client/src/lib/homeScreenApp.test.ts`: the keeper, enrol, reload, sign-out.
- `install/test/api-bypass-paths-test.sh`: the new paths, and that
  `/api/home-screen-app` and the branding API itself can never be bypassed.
