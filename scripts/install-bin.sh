#!/usr/bin/env bash
# Standalone installer for prebuilt Zergr on Linux x86_64 (no git clone, Rust, or Zig needed).
set -euo pipefail

[[ $(uname -s) == Linux ]] || { echo 'This installer is for Linux.' >&2; exit 1; }
[[ $(uname -m) == x86_64 ]] || { echo 'Prebuilt binaries are currently x86_64 only.' >&2; exit 1; }

base="https://github.com/lorenzo-ulter/zergr/releases/latest/download"
data=${XDG_DATA_HOME:-$HOME/.local/share}
config=${XDG_CONFIG_HOME:-$HOME/.config}/zergr
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$HOME/.local/bin" "$data/applications" "$config/layouts" "$config/themes"

echo "Downloading Zergr binary..."
rm -f "$HOME/.local/bin/zergr"
curl -fL "$base/zergr-linux-x86_64" -o "$HOME/.local/bin/zergr"
chmod +x "$HOME/.local/bin/zergr"

echo "Downloading icons and extras..."
curl -fL "$base/zergr-assets.tar.gz" -o "$tmp/assets.tar.gz"
tar -xzf "$tmp/assets.tar.gz" -C "$tmp"

for size in 16 24 32 48 64 128 256 512; do
  mkdir -p "$data/icons/hicolor/${size}x${size}/apps"
  cp "$tmp/assets/icons/zergr/zergr-$size.png" "$data/icons/hicolor/${size}x${size}/apps/zergr.png"
done

for f in "$tmp"/extras/layouts/*.json; do
  [[ -f $f ]] && [[ ! -e "$config/layouts/$(basename "$f")" ]] && cp "$f" "$config/layouts/"
done
for f in "$tmp"/extras/themes/*.json; do
  [[ -f $f ]] && [[ ! -e "$config/themes/$(basename "$f")" ]] && cp "$f" "$config/themes/"
done

cat > "$data/applications/zergr.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Zergr
Comment=Terminals and coding agents that keep running
Exec=$HOME/.local/bin/zergr
Icon=zergr
Terminal=false
Categories=Development;
StartupWMClass=zergr
EOF

update-desktop-database "$data/applications" 2>/dev/null || true
[[ -f $data/icons/hicolor/icon-theme.cache ]] && gtk-update-icon-cache -f -t "$data/icons/hicolor" >/dev/null 2>&1 || true

echo "Installed Zergr! Run 'zergr' or launch Zergr from your app launcher."
