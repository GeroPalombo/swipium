#!/usr/bin/env bash
# Build one variant of the seeded login app with the plain Android SDK tools (no Gradle, offline).
#   ./build.sh <variant> [out-dir]
# Writes <out-dir>/seeded-login-<variant>.apk. Default out-dir: a new temp folder, never the repo.
set -euo pipefail

variants="healthy welcome slow dead spinner crash-launch crash-details"
variant="${1:-}"
if [[ -z "$variant" || " $variants " != *" $variant "* ]]; then
  echo "usage: $0 <variant> [out-dir]   variants: $variants" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
out="${2:-$(mktemp -d)}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
newest() { ls -d "$1"/* 2>/dev/null | sort -V | tail -1; }
tools="$(newest "$sdk/build-tools")"
platform="$(newest "$sdk/platforms")/android.jar"
if [[ ! -x "$tools/aapt2" || ! -f "$platform" ]]; then
  echo "no Android SDK build-tools and platform under $sdk (set ANDROID_HOME)" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/res/values" "$work/gen" "$work/classes" "$work/dex"
cp "$here/ids.xml" "$work/res/values/ids.xml"
sed "s/@VARIANT@/$variant/" "$here/AndroidManifest.xml" > "$work/AndroidManifest.xml"

"$tools/aapt2" compile --dir "$work/res" -o "$work/res.zip"
"$tools/aapt2" link -I "$platform" --manifest "$work/AndroidManifest.xml" --java "$work/gen" -o "$work/app.apk" "$work/res.zip"
javac -nowarn -source 11 -target 11 -classpath "$platform" -d "$work/classes" \
  "$work/gen/com/swipium/seededlogin/R.java" "$here/src/com/swipium/seededlogin/MainActivity.java"
find "$work/classes" -name '*.class' -print0 | xargs -0 "$tools/d8" --min-api 24 --lib "$platform" --output "$work/dex"
(cd "$work/dex" && zip -q "$work/app.apk" classes.dex)
"$tools/zipalign" -f 4 "$work/app.apk" "$work/aligned.apk"

# A throwaway key per build: nothing to keep, and nothing to leak.
keytool -genkeypair -keystore "$work/key.jks" -storepass android -keypass android -alias seeded \
  -keyalg RSA -keysize 2048 -validity 365 -dname "CN=Seeded Login" >/dev/null 2>&1
apk="$out/seeded-login-$variant.apk"
"$tools/apksigner" sign --ks "$work/key.jks" --ks-pass pass:android --out "$apk" "$work/aligned.apk"
rm -f "$apk.idsig"
echo "$apk"
