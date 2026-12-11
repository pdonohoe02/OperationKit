/**
 * Checks for the iPhone shell that run anywhere (no Mac): `npm test` in mobile/.
 * The macOS CI job then proves the same project actually builds (obj 902334).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { decodePng, pngRgbaToRgb } from './png-rgb.mjs'

const require = createRequire(import.meta.url)
const cfg = require('./shell-config.cjs')
const here = path.dirname(fileURLToPath(import.meta.url))
const mobile = path.resolve(here, '..')
const repo = path.resolve(mobile, '..')
const app = path.join(mobile, 'ios/App/App')
const read = rel => fs.readFileSync(path.join(mobile, rel), 'utf8')

test('the shell opens the install through the same-origin Home Screen start route', () => {
  const c = cfg.shellConfig({ OK_IOS_APP_URL: 'https://ok.example.org' })
  assert.equal(c.server.url, 'https://ok.example.org/api/pwa/start')
  assert.deepEqual(c.server.allowNavigation, ['ok.example.org'])
  assert.equal(c.server.errorPath, 'offline.html')
  assert.equal(c.ios.contentInset, 'never', 'edge to edge, so env(safe-area-inset-*) is real')
  assert.equal(c.appId, 'com.operationkit.app')
  assert.equal(c.appName, 'Operation Kit')
  assert.match(c.appendUserAgent, /^OKNativeShell\//)
  assert.equal(c.server.cleartext, undefined)
})

test('with no address set the build still works against a placeholder origin', () => {
  assert.equal(cfg.shellConfig({}).server.url, `${cfg.DEFAULT_APP_URL}/api/pwa/start`)
})

test('the app address must be a plain https origin', () => {
  for (const bad of ['http://ok.example.org', 'https://ok.example.org/app', 'https://ok.example.org/?x=1',
    'https://user:pw@ok.example.org', 'javascript:alert(1)', 'not a url', 'https://ok.example.org/#a']) {
    assert.throws(() => cfg.resolveAppOrigin(bad), undefined, bad)
  }
  assert.equal(cfg.resolveAppOrigin('https://ok.example.org/'), 'https://ok.example.org')
  assert.equal(cfg.resolveAppOrigin('http://localhost:5173'), 'http://localhost:5173')
})

test('extra in-app hosts are exact names only, never wildcards', () => {
  assert.deepEqual(cfg.resolveExtraNavHosts('Team.cloudflareaccess.com, team.cloudflareaccess.com'), ['team.cloudflareaccess.com'])
  for (const bad of ['*.cloudflareaccess.com', '*', 'evil.com/path', 'https://x.com', '-x.com', 'localhost']) {
    assert.throws(() => cfg.resolveExtraNavHosts(bad), undefined, bad)
  }
  const c = cfg.shellConfig({ OK_IOS_APP_URL: 'https://ok.example.org', OK_IOS_EXTRA_NAV_HOSTS: 'team.cloudflareaccess.com,ok.example.org' })
  assert.deepEqual(c.server.allowNavigation, ['ok.example.org', 'team.cloudflareaccess.com'])
})

test('Info.plist: brand name, operationkit:// deep links, every orientation, arm64, export compliance', () => {
  const plist = read('ios/App/App/Info.plist')
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Operation Kit<\/string>/)
  assert.match(plist, /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>operationkit<\/string>/)
  // Every orientation, for the phone list AND the ~ipad list (obj 902575).
  const lists = [...plist.matchAll(/<key>UISupportedInterfaceOrientations(~ipad)?<\/key>\s*<array>([\s\S]*?)<\/array>/g)]
  assert.equal(lists.length, 2)
  for (const [, , body] of lists) {
    for (const o of ['Portrait', 'PortraitUpsideDown', 'LandscapeLeft', 'LandscapeRight']) assert.match(body, new RegExp(`UIInterfaceOrientation${o}<`))
  }
  assert.match(plist, /<string>arm64<\/string>/)
  assert.doesNotMatch(plist, /armv7/)
  assert.match(plist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/)
  assert.match(plist, /<key>UILaunchStoryboardName<\/key>\s*<string>LaunchScreen<\/string>/)
})

test('full screen on a big screen: never a letterboxed compatibility window (obj 902575)', () => {
  // An iPhone-only app runs in a phone-sized box with black bars on an unfolded
  // foldable or an iPad. iPhone + iPad family and no UIRequiresFullScreen lets
  // iOS give it the whole, resizable window.
  const plist = read('ios/App/App/Info.plist')
  assert.match(plist, /<key>UIRequiresFullScreen<\/key>\s*<false\/>/)
  const pbx = read('ios/App/App.xcodeproj/project.pbxproj')
  assert.equal((pbx.match(/TARGETED_DEVICE_FAMILY = "1,2";/g) || []).length, 2)
  assert.doesNotMatch(pbx, /TARGETED_DEVICE_FAMILY = 1;/)
  // The launch screen is constraint-based and resizes with the window.
  const sb = read('ios/App/App/Base.lproj/LaunchScreen.storyboard')
  assert.match(sb, /widthSizable="YES" heightSizable="YES"/)
  // The shell tells the page about a size-class change too, not only a bounds change.
  const view = read('ios/App/App/CapacitorView.swift')
  assert.match(view, /registerForTraitChanges\(\[UITraitHorizontalSizeClass\.self, UITraitVerticalSizeClass\.self\]/)
  assert.doesNotMatch(view, /supportedInterfaceOrientations/, 'orientations come from Info.plist (Capacitor reads it), not a hard-coded mask')
})

test('built with the iOS 27.1 SDK or newer: an older SDK frames the app on a foldable iPhone (obj 902678)', () => {
  // iOS picks compatibility mode (black bars, rotate button) from the SDK the app was
  // built with; no Info.plist key changes it. `macos-latest` only has Xcode 26.
  const select = read('scripts/select-xcode.sh')
  assert.match(select, /MIN_IOS_SDK="\$\{MIN_IOS_SDK:-27\.1\}"/)
  assert.match(select, /xcodebuild -version -sdk iphoneos SDKVersion/)
  assert.match(select, /exit 1/)
  for (const wf of ['ios.yml', 'ios-testflight.yml']) {
    const text = fs.readFileSync(path.join(mobile, '..', '.github', 'workflows', wf), 'utf8')
    const macJobs = text.match(/runs-on: (?!ubuntu)\S+/g) ?? []
    assert.deepEqual(macJobs, ['runs-on: xcode-27'], `${wf}: every macOS job runs on the Xcode 27 image`)
    assert.ok(!/runs-on: macos-latest/.test(text), `${wf}: macos-latest has no Xcode 27`)
    assert.match(text, /working-directory: mobile\/scripts\n\s+run: bash select-xcode\.sh/, `${wf}: selects Xcode through the SDK check`)
    assert.match(text, /Print :DTPlatformVersion/, `${wf}: checks the SDK the app was really built with`)
  }
})

test('Xcode project: bundle id, iPhone and iPad, push entitlement, and NO team id or signing identity baked in', () => {
  const pbx = read('ios/App/App.xcodeproj/project.pbxproj')
  assert.equal((pbx.match(/PRODUCT_BUNDLE_IDENTIFIER = com\.operationkit\.app;/g) || []).length, 2)
  assert.equal((pbx.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g) || []).length, 2)
  // The Team ID is passed by the TestFlight job at build time, never committed.
  assert.doesNotMatch(pbx, /DEVELOPMENT_TEAM\s*=\s*[A-Z0-9]{10}/)
  assert.doesNotMatch(pbx, /PROVISIONING_PROFILE/)
  const ent = read('ios/App/App/App.entitlements')
  assert.match(ent, /<key>aps-environment<\/key>/)
})

test('native shell forwards push registration and announces size changes to the page', () => {
  const del = read('ios/App/App/AppDelegate.swift')
  assert.match(del, /capacitorDidRegisterForRemoteNotifications/)
  assert.match(del, /capacitorDidFailToRegisterForRemoteNotifications/)
  const view = read('ios/App/App/CapacitorView.swift')
  assert.match(view, /OperationKitBridgeViewController\(\)/)
  assert.match(view, /ok-native-resize/)
  assert.match(view, /contentInsetAdjustmentBehavior = \.never/)
})

test('app icon: 1024px light, dark and tinted, RGB with no alpha channel (App Store rule)', () => {
  const dir = path.join(app, 'Assets.xcassets/AppIcon.appiconset')
  const contents = JSON.parse(fs.readFileSync(path.join(dir, 'Contents.json'), 'utf8'))
  assert.equal(contents.images.length, 3)
  for (const img of contents.images) {
    const png = decodePng(fs.readFileSync(path.join(dir, img.filename)))
    assert.equal(png.width, 1024, img.filename)
    assert.equal(png.height, 1024, img.filename)
    assert.equal(png.channels, 3, `${img.filename} must have no alpha channel`)
  }
  assert.deepEqual(contents.images.map(i => i.appearances?.[0]?.value ?? 'light'), ['light', 'dark', 'tinted'])
})

test('launch screen: the Operation Kit mark centred on the Calm canvas, light and dark', () => {
  const sb = read('ios/App/App/Base.lproj/LaunchScreen.storyboard')
  assert.match(sb, /image="LaunchMark"/)
  assert.match(sb, /name="LaunchBackground"/)
  assert.match(sb, /firstAttribute="centerX"/)
  assert.match(sb, /firstAttribute="centerY"/)
  const color = JSON.parse(fs.readFileSync(path.join(app, 'Assets.xcassets/LaunchBackground.colorset/Contents.json'), 'utf8'))
  const hex = c => ['red', 'green', 'blue'].map(k => c.color.components[k].replace('0x', '')).join('').toLowerCase()
  assert.deepEqual(color.colors.map(hex), ['ffffff', '191919'])
  const marks = JSON.parse(fs.readFileSync(path.join(app, 'Assets.xcassets/LaunchMark.imageset/Contents.json'), 'utf8'))
  for (const img of marks.images) assert.ok(fs.existsSync(path.join(app, 'Assets.xcassets/LaunchMark.imageset', img.filename)), img.filename)
})

test('icon, splash and web icons are the real wordmark mark, not the sample Calm mark (obj 902377)', () => {
  const brand = path.join(repo, 'app/client/src/assets/brand')
  const ring = fs.readFileSync(path.join(brand, 'wordmark.svg'), 'utf8').match(/<path fill-rule="evenodd" d="([^"]+)"/)[1]
  const sources = ['design/app-icon.svg', 'design/app-icon-dark.svg', 'design/app-icon-tinted.svg', 'design/launch-mark.svg',
    'design/launch-mark-dark.svg', 'www/mark.svg', 'www/mark-dark.svg'].map(rel => [rel, read(rel)])
  sources.push(['favicon.svg', fs.readFileSync(path.join(brand, 'favicon.svg'), 'utf8')])
  for (const [rel, svg] of sources) {
    assert.ok(svg.includes(ring), `${rel} must carry the wordmark's ring path`)
    assert.doesNotMatch(svg, /#2B2BE8/i, `${rel} must not use the sample Calm ring colour`)
  }
  assert.match(read('design/app-icon.svg'), /fill="#16163A"/)
  assert.match(read('design/app-icon-dark.svg'), /fill="#F3F0E8"/)
  // The rendered PNGs: navy ring pixels, none of the sample's purple-blue.
  const near = (px, i, [r, g, b]) => Math.abs(px[i] - r) + Math.abs(px[i + 1] - g) + Math.abs(px[i + 2] - b) < 24
  const pngs = [path.join(app, 'Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png'), path.join(app, 'Assets.xcassets/LaunchMark.imageset/launch-mark@3x.png'),
    ...['apple-touch-icon.png', 'app-icon-192.png', 'app-icon-512.png', 'app-icon-maskable-512.png'].map(f => path.join(brand, f))]
  for (const file of pngs) {
    const png = decodePng(fs.readFileSync(file))
    let navy = 0
    let sample = 0
    for (let i = 0; i < png.pixels.length; i += png.channels) {
      if (png.channels === 4 && png.pixels[i + 3] < 250) continue
      if (near(png.pixels, i, [0x16, 0x16, 0x3a])) navy++
      if (near(png.pixels, i, [0x2b, 0x2b, 0xe8])) sample++
    }
    assert.ok(navy > png.width * png.height * 0.05, `${path.basename(file)}: navy ring missing`)
    assert.equal(sample, 0, `${path.basename(file)}: sample Calm colour present`)
  }
})

test('pngRgbaToRgb flattens alpha onto white', () => {
  // 1x1 RGBA PNG: half-transparent black.
  const raw = Buffer.from([0, 0, 0, 0, 128])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); return Buffer.concat([l, Buffer.from(t), d, Buffer.alloc(4)]) }
  const rgba = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  const out = decodePng(pngRgbaToRgb(rgba))
  assert.equal(out.channels, 3)
  assert.deepEqual([...out.pixels], [127, 127, 127])
})

test('no Apple credential is ever committed under mobile/ or in the iOS workflows', () => {
  const files = []
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'build' || e.name.startsWith('.')) continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else files.push(p)
    }
  }
  walk(mobile)
  for (const wf of ['ios.yml', 'ios-testflight.yml']) files.push(path.join(repo, '.github/workflows', wf))
  for (const f of files) {
    assert.ok(!/\.(p8|p12|mobileprovision|cer)$/i.test(f), `credential-shaped file committed: ${f}`)
    if (!/\.(png)$/i.test(f)) {
      const text = fs.readFileSync(f, 'utf8')
      assert.doesNotMatch(text, /-----BEGIN (EC |ENCRYPTED )?PRIVATE KEY-----/, f)
    }
  }
})

test('the resize payload is written with "." decimals on every iPhone region (audit F14)', () => {
  const swift = read('ios/App/App/CapacitorView.swift')
  // Every String(format:) that prints a float must pin the POSIX locale: the
  // result is JavaScript source, and a de_DE / fr_FR phone would write "390,0".
  const calls = [...swift.matchAll(/String\(\s*format:\s*"([^"]*)",(\s*locale:\s*Locale\(identifier:\s*"[^"]*"\))?/g)]
  const floatCalls = calls.filter(m => /%[0-9.]*[fgeFGE]/.test(m[1]))
  assert.ok(floatCalls.length > 0, 'the resize payload format call was not found')
  for (const m of floatCalls) {
    assert.match(m[2] || '', /locale:\s*Locale\(identifier:\s*"en_US_POSIX"\)/, `String(format: "${m[1]}") is not pinned to en_US_POSIX`)
  }
  // What the phone hands evaluateJavaScript must parse as JS with POSIX
  // decimals, and is exactly what breaks with a comma-decimal locale.
  const fmt = floatCalls.find(m => m[1].includes('width:'))[1]
  const values = [390, 844, 47, 0, 34, 0]
  const fill = locale => { let i = 0; return fmt.replace(/%\.1f/g, () => values[i++].toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })) }
  const posix = fill('en-US')
  assert.deepEqual(new Function(`return ${posix}`)(), { width: 390, height: 844, top: 47, right: 0, bottom: 34, left: 0 })
  const german = fill('de-DE')
  assert.match(german, /390,0/, 'sanity: de-DE writes comma decimals')
  assert.throws(() => new Function(`return ${german}`)(), SyntaxError)
})

test('both iOS workflows pass OK_IOS_EXTRA_NAV_HOSTS to every build that reads OK_IOS_APP_URL', () => {
  for (const wf of ['ios.yml', 'ios-testflight.yml']) {
    const text = fs.readFileSync(path.join(repo, '.github/workflows', wf), 'utf8')
    const appUrl = text.match(/^\s+OK_IOS_APP_URL: \$\{\{ vars\.OK_IOS_APP_URL \}\}$/gm) || []
    const extra = text.match(/^\s+OK_IOS_EXTRA_NAV_HOSTS: \$\{\{ vars\.OK_IOS_EXTRA_NAV_HOSTS \}\}$/gm) || []
    assert.ok(appUrl.length > 0, `${wf}: no OK_IOS_APP_URL env`)
    assert.ok(extra.length > 0, `${wf}: OK_IOS_EXTRA_NAV_HOSTS is not passed to the build`)
    // Job-level build env blocks (indented 6) carry both; a step-level check may only read the URL.
    const jobLevel = re => (text.match(re) || []).length
    assert.equal(jobLevel(/^ {6}OK_IOS_EXTRA_NAV_HOSTS: /gm), jobLevel(/^ {6}OK_IOS_APP_URL: /gm), `${wf}: a build job reads OK_IOS_APP_URL but not OK_IOS_EXTRA_NAV_HOSTS`)
  }
})

test('ios.yml runs when the brand assets the shell tests read change', () => {
  const text = fs.readFileSync(path.join(repo, '.github/workflows/ios.yml'), 'utf8')
  const pathBlocks = [...text.matchAll(/paths:\n((?:\s+- '.*'\n)+)/g)].map(m => m[1])
  assert.equal(pathBlocks.length, 2, 'pull_request and push path filters')
  for (const b of pathBlocks) assert.match(b, /- 'app\/client\/src\/assets\/brand\/\*\*'/)
})

test('the TestFlight archive is ad-hoc signed with no profile and no Apple account; distribution signing happens at export (obj 902557)', () => {
  // Automatic signing at ARCHIVE time always uses an Apple Development identity
  // and asks Apple for an iOS App Development profile, which needs a registered
  // device ("Your team has no devices", runs 47785425210 / 47805993260), and
  // each such run minted a new development certificate. So the archive is
  // ad-hoc ("-"), manual style, no profile and no App Store Connect key; the
  // export (method app-store-connect) signs with the cloud-managed Apple
  // Distribution certificate through the key. The project itself stays
  // Automatic with no Release identity ("Apple Distribution" next to
  // Automatic is "conflicting provisioning settings", runs 47798183353 /
  // 47798376693).
  const text = fs.readFileSync(path.join(repo, '.github/workflows/ios-testflight.yml'), 'utf8')
  const cmds = [...text.matchAll(/xcodebuild -project[\s\S]*?\barchive\b/g)].map(m => m[0])
  assert.equal(cmds.length, 1, 'exactly one archive command')
  const archive = cmds[0]
  assert.match(archive, /-configuration Release\b/)
  assert.match(archive, /-sdk iphoneos\b/)
  assert.match(archive, /-destination 'generic\/platform=iOS'/)
  assert.doesNotMatch(archive, /-allowProvisioningUpdates/, 'the archive must not touch the Apple account')
  for (const f of ['-authenticationKeyPath', '-authenticationKeyID', '-authenticationKeyIssuerID'])
    assert.ok(!archive.includes(f), `${f} must not be on the archive command`)
  for (const s of ['CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY="-"', 'AD_HOC_CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=NO',
    'PROVISIONING_PROFILE_SPECIFIER=""', 'PROVISIONING_PROFILE=""', 'DEVELOPMENT_TEAM="$APPLE_TEAM_ID"', 'CURRENT_PROJECT_VERSION="$BUILD_NUMBER"'])
    assert.ok(archive.includes(s), `${s} on the archive command`)
  // CODE_SIGNING_ALLOWED=NO would drop the entitlements (push) from the archive.
  assert.doesNotMatch(archive, /\bCODE_SIGNING_ALLOWED(\[[^\]]*\])?=/)
  assert.doesNotMatch(archive, /Apple (Development|Distribution)|iPhone (Developer|Distribution)/, 'no named identity on the archive')
  assert.match(text, /codesign -d --entitlements -/, 'the archived app entitlements are checked')
  assert.match(text, /aps-environment/, 'the check looks for the push entitlement')
  const exportCmd = (text.match(/xcodebuild -exportArchive[\s\S]*?-authenticationKeyIssuerID[^\n]*/) || [''])[0]
  assert.match(exportCmd, /-allowProvisioningUpdates/, 'export signs through the Apple account')
  for (const f of ['-authenticationKeyPath', '-authenticationKeyID', '-authenticationKeyIssuerID'])
    assert.ok(exportCmd.includes(f), `${f} on the export command`)
  assert.match(text, /<key>signingStyle<\/key><string>automatic<\/string>/)
  assert.match(text, /Admin role/, 'a cloud signing permission error names the Admin role')
  // No certificate, CSR or .p12 is ever made by the workflow.
  assert.doesNotMatch(text, /openssl (req|pkcs12)|security (import|create-keychain)/)
  assert.match(text, /<key>method<\/key><string>app-store-connect<\/string>/, 'export is App Store distribution')

  const scheme = read('ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme')
  assert.match(scheme, /<ArchiveAction\s+buildConfiguration = "Release"/, 'App scheme archives Release')

  const pbx = read('ios/App/App.xcodeproj/project.pbxproj')
  const configs = [...pbx.matchAll(/\/\* (\w+) \*\/ = \{\s*isa = XCBuildConfiguration;\s*buildSettings = \{([\s\S]*?)\n\t\t\t\};\s*name = (\w+);/g)]
    .map(m => ({ name: m[3], settings: m[2], isTarget: /PRODUCT_BUNDLE_IDENTIFIER/.test(m[2]) }))
  const target = configs.filter(c => c.isTarget)
  const project = configs.filter(c => !c.isTarget)
  assert.equal(target.length, 2, 'App target Debug + Release')
  assert.equal(project.length, 2, 'project Debug + Release')
  const identity = c => [...c.settings.matchAll(/"?CODE_SIGN_IDENTITY(\[[^\]]*\])?"? = "?([^";]*)"?;/g)].map(m => m[2])

  for (const c of target) {
    assert.match(c.settings, /CODE_SIGN_STYLE = Automatic;/, `${c.name}: automatic signing`)
    assert.doesNotMatch(c.settings, /PROVISIONING_PROFILE(_SPECIFIER)? = "?[^";\s]+/, `${c.name}: no manual profile`)
  }
  // Release (what archive builds): automatic signing chooses the identity, so
  // no Release level hard-codes one (Apple Distribution conflicts with
  // Automatic; a development identity needs a registered device).
  for (const c of configs.filter(c => c.name === 'Release'))
    assert.deepEqual(identity(c), [], `${c.isTarget ? 'target' : 'project'} Release must not hard-code CODE_SIGN_IDENTITY`)
  // Debug stays on a development identity (or inherits one).
  for (const c of configs.filter(c => c.name === 'Debug'))
    for (const id of identity(c)) assert.match(id, /^(iPhone Developer|Apple Development)$/, `${c.isTarget ? 'target' : 'project'} Debug identity`)
})
