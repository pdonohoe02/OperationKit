#!/usr/bin/env bash
# Pick the Xcode the iPhone app is built with, and refuse an SDK that is too old
# (obj 902678).
#
# Why: iOS decides how an app is shown on a foldable iPhone from the SDK it was
# BUILT with, not from any Info.plist key. Built with Xcode 26 the app runs in a
# compatibility window the size of an iPhone 17 (black bars, a system rotate
# button, the rotation forgotten at the next launch). Built with Xcode 27 it
# fills most of the screen; from Xcode 27.1 it fills all of it.
# Source: Apple DTS, https://developer.apple.com/forums/thread/847856
# TestFlight build 12 (2026-12-07) was built with Xcode 26.6 because
# `runs-on: macos-latest` is the macOS 26 image, whose newest Xcode is 26.6.
#
# Usage: bash scripts/select-xcode.sh           # select + check (CI, macOS)
#        MIN_IOS_SDK=27.1 bash scripts/select-xcode.sh
set -euo pipefail

MIN_IOS_SDK="${MIN_IOS_SDK:-27.1}"

# version_ge A B: true when A >= B (dotted numbers).
version_ge() {
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$2" ]
}

if [ "${1:-}" = "--self-test" ]; then
  version_ge 27.1 27.1 && version_ge 27.2 27.1 && version_ge 28.0 27.1 && version_ge 27.10 27.2
  ! version_ge 26.5 27.1 && ! version_ge 27.0 27.1 && ! version_ge 26.6 27.1
  echo "select-xcode self-test ok"
  exit 0
fi

xcode="$(ls -d /Applications/Xcode_*.app 2>/dev/null | grep -v -i beta | sort -V | tail -1 || true)"
if [ -n "$xcode" ]; then sudo xcode-select -s "$xcode/Contents/Developer"; fi
xcodebuild -version

sdk="$(xcodebuild -version -sdk iphoneos SDKVersion)"
echo "iPhone SDK: $sdk (need $MIN_IOS_SDK or newer)"
if ! version_ge "$sdk" "$MIN_IOS_SDK"; then
  echo "::error title=iPhone SDK too old::This runner's newest Xcode has the iOS $sdk SDK. The app must be built with iOS $MIN_IOS_SDK or newer, or a foldable iPhone shows it in a small compatibility window with black bars. Use a runner image that has Xcode $MIN_IOS_SDK+ (label xcode-27)."
  exit 1
fi
