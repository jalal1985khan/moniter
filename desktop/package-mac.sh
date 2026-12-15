#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
version=$(node -p "require('./mac.cjs').extraMetadata.version")
out=$(node -p "require('./mac.cjs').directories.output")
if [[ ${1:-} != --package-only ]]; then
  ./node_modules/.bin/electron-builder --mac --arm64 --x64 --dir --config mac.cjs --publish never
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for arch in arm64 x64; do
  sourceDir=mac-arm64
  if [[ $arch == x64 ]]; then sourceDir=mac; fi
  app="$tmp/$arch/Gecko.v2 Build.app"
  mkdir -p "$tmp/$arch"
  ditto "$out/$sourceDir/Gecko.v2 Build.app" "$app"
  test "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
  codesign --force --deep --sign - "$app"
  codesign --verify --deep --strict "$app"
  file "$app/Contents/MacOS/Gecko.v2 Build"
  name="Gecko.v2-Build-$version-mac-$arch.zip"
  ditto -c -k --keepParent "$app" "$tmp/$name"
  ditto -x -k "$tmp/$name" "$tmp/check-$arch"
  codesign --verify --deep --strict "$tmp/check-$arch/Gecko.v2 Build.app"
  mv "$tmp/$name" "$out/$name"
done
(cd "$out" && shasum -a 256 Gecko.v2-Build-"$version"-mac-*.zip >SHA256SUMS.txt)
