#!/usr/bin/env bash
# Zergr Factory AWS EC2 Bootstrap (Ubuntu 24.04 LTS)
# Paste into EC2 User Data or run over SSH on a fresh t3.large / m7i.xlarge.
set -euo pipefail

USER_NAME="${SUDO_USER:-ubuntu}"
USER_HOME="$(eval echo "~${USER_NAME}")"

echo "==> Updating apt & installing base tools..."
sudo apt-get update -y
sudo apt-get install -y git curl jq ripgrep build-essential tmux ca-certificates gnupg

echo "==> Installing Node.js 22 LTS..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "==> Installing GitHub CLI (gh)..."
if ! command -v gh >/dev/null 2>&1; then
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages/ stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  sudo apt-get update -y && sudo apt-get install -y gh
fi

echo "==> Installing Tailscale..."
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi

if [ -n "${TAILSCALE_AUTHKEY:-}" ]; then
  sudo tailscale up --ssh --authkey="${TAILSCALE_AUTHKEY}" --hostname="${FACTORY_HOSTNAME:-zergr-factory}"
fi

echo "==> Installing coding agent CLIs (Claude Code & Codex)..."
sudo npm install -g @anthropic-ai/claude-code @openai/codex

echo "==> Installing herdr-core (hc) for live Zergr terminal streaming..."
sudo -u "${USER_NAME}" -H bash -lc 'curl -fsSL https://releases.herdr.dev/core/install.sh | sh'

echo "==> Cloning Zergr factory..."
sudo -u "${USER_NAME}" -H bash -lc '
  mkdir -p ~/repos
  if [ ! -d ~/zergr ]; then
    git clone --depth 1 --branch zergr https://github.com/lorenzo-ulter/zergr.git ~/zergr
  else
    git -C ~/zergr pull --ff-only
  fi
  [ -f ~/zergr/factory/.env ] || cp ~/zergr/factory/.env.example ~/zergr/factory/.env
'

echo "==> Installing zergr-factory systemd service..."
sudo cp "${USER_HOME}/zergr/factory/zergr-factory.service" /etc/systemd/system/zergr-factory.service
sudo sed -i "s|__USER__|${USER_NAME}|g; s|__HOME__|${USER_HOME}|g" /etc/systemd/system/zergr-factory.service
sudo systemctl daemon-reload

cat <<'EOF'

==========================================================
Zergr Factory bootstrap complete! Next 4 quick steps:
  1. Join Tailscale (if not via authkey):
       sudo tailscale up --ssh --hostname=zergr-factory
  2. Auth GitHub & your agent CLI:
       gh auth login
       claude login   # or codex login
  3. Clone your target repo into ~/repos/<your-repo> and edit:
       nano ~/zergr/factory/.env
  4. Start herdr-core + factory daemon:
       ~/.local/bin/hc server start
       sudo systemctl enable --now zergr-factory
       journalctl -u zergr-factory -f
==========================================================
EOF
