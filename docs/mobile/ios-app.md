# Operation Kit iPhone app (obj 902334)

A native iPhone app that opens the live Operation Kit web app. It is a thin
[Capacitor](https://capacitorjs.com) shell (`mobile/` in this repo): it bundles
none of the product. The phone loads the install's own site, so every web
deploy reaches the app at once, with no new app build.

Status: **built and tested unsigned. Signing and TestFlight wait on the Apple
credentials listed below.** Nothing is uploaded until they exist.

## What is in it

| Piece | Where |
|---|---|
| Xcode project (Capacitor 9, Swift Package Manager, no CocoaPods) | `mobile/ios/App` |
| Shell settings: which site it opens, which hosts stay in the app | `mobile/scripts/shell-config.cjs` (read by `mobile/capacitor.config.js`) |
| App icon: the Operation Kit "O" mark taken from the sidebar wordmark (`app/client/src/assets/brand/wordmark.svg`), light, dark and tinted (1024 px, no alpha channel) | `mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset`, sources in `mobile/design/` |
| Launch screen: the same wordmark mark, 120 pt, centred on the Calm canvas (white / #191919) | `mobile/ios/App/App/Base.lproj/LaunchScreen.storyboard` |
| Offline page with a Try again button | `mobile/www/offline.html` |
| Size, fold and safe-area handling | `mobile/ios/App/App/CapacitorView.swift` |
| Push hand-off to the plugin (unused until signed) | `mobile/ios/App/App/AppDelegate.swift`, `App.entitlements` |
| Web side: deep links, notification taps, push registration | `app/client/src/lib/nativeShell.ts`, `hooks/useNativeShell.ts` |
| Server side: push status, phone registration, the Needs-you push | `app/server/src/routes/native-push.ts`, `services/native-push.ts` |
| Unsigned CI build | `.github/workflows/ios.yml` |
| Signed build + TestFlight upload (skips until the secrets exist) | `.github/workflows/ios-testflight.yml` |

Name **Operation Kit**, bundle id **`com.operationkit.app`**, iPhone and iPad (obj 902575: an iPhone-only app is letterboxed on an unfolded foldable),
every orientation, full screen and resizable (no `UIRequiresFullScreen`).

### How it opens and stays signed in

The app opens `<install>/api/pwa/start`, the same start route the Home Screen
web app uses ([Home-Screen-App.md](../wiki/Home-Screen-App.md)). With the
phone's pass it reopens the Cloudflare Access and app sessions on the install's
own address; without one it shows the same-origin **Connect this app** page
(Settings → Phone app → Get a code). Every page of the install opens inside the
app; any other site opens in Safari. Inside the app the web code counts as a
Home Screen app (`isStandaloneApp`), so it keeps its sign-in fresh the same way.

The install needs its own Access service token for this. If **Connect this app**
says "This install cannot reopen the Cloudflare sign-in by itself yet", the
operator runs, once (obj 902561):

```bash
sudo bash /opt/operationkit-src/install/cloudflare.sh service-auth --config /opt/operationkit-src/client.conf
sudo bash /opt/operationkit-src/install/update.sh --config /opt/operationkit-src/client.conf
```

The first creates the token and its 30-minute Service Auth policy and stores the
two values in `secrets/stack.env`; `update.sh` recreates the app container so it
reads them. Details: [Home-Screen-App.md](../wiki/Home-Screen-App.md).

### Phone, foldable, rotation

The web view runs edge to edge, so the page's `env(safe-area-inset-*)` padding
(obj 902333) sees the real notch and home-indicator insets. The phone and
foldable layouts from obj 902317 (Tailwind `fold:` / `short:`,
`useFoldTwoPane()`) apply as they do in Safari: the outer screen (about
466×678) gets the short phone layout, the open screen (about 951×669) the
two-pane layout. On every fold, unfold or rotation the shell paints the Calm
canvas behind the page (no white flash) and sends the page one
`ok-native-resize` event with the new size and insets.

Obj 902575 (iPhone Duo): the app is iPhone + iPad family with
`UIRequiresFullScreen` false and all four orientations, so iOS never letterboxes
it in a compatibility window on a big screen. Unfolded or on its side (from 840px
landscape) the Agents list sits beside the open chat. Folded, when the cover
screen has a camera strip down one side, the five main tabs move into that strip
as a slim rail and the bottom bar goes away (a regular phone keeps the bar). An
iPad build means App Store Connect asks for iPad screenshots at the next
submission. Evidence: `tests/smoke/calm-902575-duo-layouts/`.

Obj 902678: those Info.plist settings were not what framed the app. iOS chooses
how to show an app on a foldable iPhone from the **SDK it was built with**: built
with Xcode 26 it runs in a compatibility window the size of an iPhone 17 (black
bars, a system rotate button, the rotation forgotten at the next launch); built
with Xcode 27 it fills most of the screen; from Xcode 27.1 it fills all of it.
No Info.plist key changes this ([Apple DTS](https://developer.apple.com/forums/thread/847856)).
TestFlight build 12 was built with Xcode 26.6 because the workflows ran on
`macos-latest` (the macOS 26 image). Both iOS workflows now run on the `xcode-27`
image, select Xcode through `mobile/scripts/select-xcode.sh` (fails when the
iPhone SDK is older than 27.1) and check `DTPlatformVersion` of the built app.
The web side never locked anything: the manifest has no `orientation`, and the
page has `viewport-fit=cover`. A short landscape phone window (the outer screen
on its side, about 594×368) puts the nav in a left rail instead of the bottom bar,
and the Board shows columns from 640px. Evidence:
`tests/smoke/duo-902678-full-screen-layouts/`.

### Deep links

| Link | Opens |
|---|---|
| `operationkit://o/<card>` (or `card/<card>`) | the card |
| `operationkit://loops/<loop>` (or `loop/<loop>`) | the loop page |
| `operationkit://needs-you` | Needs you |
| `operationkit://feed` | the Feed |
| `operationkit://open?path=/settings/phone-app` | any page of the app (no `/api/`, no other host) |
| a link to a page of the install, from inside the app | that page, in the app |
| a tapped push notification | the page the server put in it (the card, else the loop) |

If the person is not signed in yet, the link goes through `/api/pwa/start?next=…`
and lands on the page after sign-in. A link that opened the app from cold opens
once, not again on a later reload.

`https://` links tapped in other apps (Messages, Mail) still open in Safari:
that needs Universal Links, which need the Team ID. See "Later" below.

### Push for Needs-you decisions: wired, OFF

Push is sent only when BOTH hold (checked on every decision):

1. `settings.native_push_enabled = '1'` (env `CC_NATIVE_PUSH_ENABLED` wins; no row = off), and
2. an APNs auth key on the server, by name: `APNS_KEY_ID`, `APNS_TEAM_ID`,
   `APNS_KEY_P8` (Settings → Secrets; optional `APNS_BUNDLE_ID`, default
   `com.operationkit.app`).

Until then `GET /api/native-push/status` answers `{enabled: false}`, the app
never asks for notification permission, `POST /api/native-push/devices` is a
`409 push_off`, and nothing is stored or sent. When on, a decision that enters
the Needs you stack goes to every registered phone of a person who could answer
it (the stack's own rule, `listDecisionQueue`), with the question (140
characters at most) and the page to open. A decision raised with no briefing is
pushed when its briefing is written. Agent keys, card tokens and Bearer tokens
cannot register a phone; only a person signed in to the app can.

## What the owner provides later

Nothing below is needed for the unsigned build, and nothing here was requested
or created by this card.

| Item | Where it comes from | Where it plugs in |
|---|---|---|
| **Apple Team ID** (10 characters) | developer.apple.com → Account → Membership details | GitHub Actions secret **`APPLE_TEAM_ID`** |
| **App Store Connect API key: Key ID** | App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys | GitHub Actions secret **`ASC_KEY_ID`** |
| **App Store Connect API key: Issuer ID** (a UUID, shown above the key list) | same page | GitHub Actions secret **`ASC_ISSUER_ID`** |
| **App Store Connect API key: the `.p8` file** (downloadable once) | same page, Download | GitHub Actions secret **`ASC_KEY_P8`**: the whole file's text, or that text base64-encoded |

Create the API key with the **Admin** role: the export signs with Xcode's
**cloud-managed** Apple Distribution certificate, and only an Admin key may use
it (a key without it fails the export with a cloud signing permission error,
and the workflow says so). No certificate, CSR, `.p12` or provisioning profile
is made or kept by the workflow, and no device is needed.

Signing happens in two stages (obj 902557), because the team has no registered
devices and so can never get an iOS App Development profile:

1. **Archive, ad-hoc.** The **Release** configuration for a generic iOS device
   is archived with `CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="-"`, no
   provisioning profile, and **no** Apple account access (no
   `-allowProvisioningUpdates`, no API key). Automatic signing at archive time
   always uses an Apple Development identity, wants a development profile and
   fails with "Your team has no devices" (and mints a new development
   certificate each try). Ad-hoc signing still embeds `App.entitlements`; the
   next step checks the archived app has `aps-environment` and fails if not.
2. **Export, App Store distribution.** `xcodebuild -exportArchive` with method
   `app-store-connect`, automatic signing and the API key creates or reuses the
   cloud-managed distribution certificate and the App Store profile, re-signs
   the app (push becomes `production`) and uploads it.

`project.pbxproj` stays on `CODE_SIGN_STYLE = Automatic` with no Release
identity (a hard-coded `Apple Distribution` there is "conflicting provisioning
settings"); the archive's command-line values override it for that one build.
`mobile/scripts/shell.test.mjs` checks all of this.

The secrets go in GitHub only (repo → Settings → Secrets and variables →
Actions → Secrets), or are copied there from the board's Settings → Secrets.
**Never commit them, never paste them into a card or chat, never print them.**
The workflow checks only that each is present and has the right shape, writes
the `.p8` to a private temp file for the signing steps, and deletes it at the
end even if the job fails. `mobile/.gitignore` ignores `*.p8`, and
`mobile/scripts/shell.test.mjs` fails if a key-shaped file or a private key
block is ever committed under `mobile/` or in the iOS workflows.

Already set: the repository variable **`OK_IOS_APP_URL`** (the install's https
address the app opens; a public value, not a secret).
Optional: the repository variable **`OK_IOS_EXTRA_NAV_HOSTS`** (comma-separated
exact hosts the app may open in place, e.g. `<team>.cloudflareaccess.com` so a
Cloudflare Access sign-in stays inside the app). Both `ios.yml` and
`ios-testflight.yml` pass it to the build.

For push later (separate from the four above, not needed for TestFlight): an
**APNs auth key** (developer.apple.com → Certificates, IDs & Profiles → Keys →
"+" → Apple Push Notifications service). Its Key ID, the Team ID and the `.p8`
text go in the board's **Settings → Secrets** as `APNS_KEY_ID`, `APNS_TEAM_ID`,
`APNS_KEY_P8`; then set `native_push_enabled` to `1`.

## First-time runbook (for later; documentation only)

1. **Register the app id.** developer.apple.com → Certificates, IDs & Profiles →
   Identifiers → "+" → App IDs → App → description "Operation Kit", explicit
   bundle id `com.operationkit.app`, tick **Push Notifications**.
2. **Create the app record.** App Store Connect → Apps → "+" → New App → iOS,
   name "Operation Kit", the bundle id above, any SKU (e.g. `operationkit-ios`).
3. **Make the API key** (table above) and add the four GitHub secrets.
4. **Run the upload.** GitHub → Actions → **ios-testflight** → Run workflow. The
   first job finds the secrets; the second archives ad-hoc, then signs for the
   App Store at export (cloud-managed distribution) and uploads build number =
   the workflow run number. App Store Connect then processes the build
   for a few minutes.
5. **TestFlight.** App Store Connect → the app → TestFlight → Internal Testing →
   "+" → a group with yourself in it, then add the build. Export compliance is
   already answered in the app (`ITSAppUsesNonExemptEncryption = false`: the app
   only uses standard HTTPS).
6. **On the phone.** Install TestFlight from the App Store, accept the invite,
   install Operation Kit. First launch shows **Connect this app**: in Safari,
   signed in, open Settings → Phone app → Get a code, and type the code in the
   app. From then on the app opens straight into the board, closed or open.

### What happens on later deploys

- **Web changes** (everything under `app/`): live in the app as soon as the
  install is deployed, like in a browser. No new build, no TestFlight step.
- **Native shell changes** (`mobile/**`): when merged to `main`,
  **ios-testflight** builds and uploads the next TestFlight build by itself.
  TestFlight testers get it automatically.
- **Right after a deploy**: the workflow also listens for a
  `repository_dispatch` event `operationkit-deployed`, so a deploy step can
  trigger a fresh build with
  `gh api repos/<owner>/<repo>/dispatches -f event_type=operationkit-deployed`.
  Nothing fires it yet; it is not needed while the shell loads the live site.
- **Without the secrets**, every one of these runs ends after a few seconds
  with the notice "TestFlight not set up yet" and nothing built or uploaded.

## Building locally (a Mac)

```bash
cd mobile
npm ci                       # Node 24+
OK_IOS_APP_URL=https://your-install npm run sync
open ios/App/App.xcodeproj   # pick a Simulator, Run
npm test                     # the checks that need no Mac
npm run render:assets        # only after the wordmark changes: rebuilds mobile/design/*.svg, the
                             # iPhone icon + launch mark and the web favicon / PWA icons from it
```

## Later (not in this card)

- **Universal links** (`https://` links from Messages or Mail open in the app):
  add the Associated Domains entitlement `applinks:<install host>`, serve
  `/.well-known/apple-app-site-association` naming `<TEAM_ID>.com.operationkit.app`,
  and put that path on the Cloudflare bypass list.
- **App Store release**: out of scope. A site in a shell can be refused under
  App Review guideline 4.2; TestFlight internal testing has no App Review.
- **Android**: the same shell would take `npx cap add android`; not started.
