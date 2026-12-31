#!/usr/bin/env bash
# Zergr Factory Hardened AWS EC2 Bootstrap (Ubuntu 24.04 LTS)
# Sets up two-user isolation (factory-foreman + unprivileged factory-agent),
# 4 GB swap, UFW egress/ingress rules (preserving VPC DNS 172.31.0.2:53),
# Tailscale (--ssh=false --advertise-tags=tag:factory), Node 22, gh, Claude/Codex, and herdr-core.
set -euo pipefail

echo "==> Installing base packages..."
sudo apt-get update -y
sudo apt-get install -y git curl jq ripgrep build-essential tmux ca-certificates gnupg ufw

echo "==> Ensuring 4 GB swapfile..."
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  grep -q "^/swapfile " /etc/fstab || echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null
fi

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

echo "==> Installing coding agent CLIs (Claude Code & Codex)..."
sudo npm install -g @anthropic-ai/claude-code @openai/codex

echo "==> Creating isolated users: factory-foreman & factory-agent (no sudo)..."
id -u factory-foreman >/dev/null 2>&1 || sudo useradd --system --create-home --shell /bin/bash factory-foreman
id -u factory-agent >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash factory-agent

echo "==> Installing herdr-core (hc) as factory-agent..."
sudo -u factory-agent -H bash -lc 'curl -fsSL https://releases.herdr.dev/core/install.sh | sh'
sudo -u factory-agent -H bash -lc 'grep -q "\.local/bin" ~/.bashrc || echo "export PATH=\"\$HOME/.local/bin:\$PATH\"" >> ~/.bashrc'

echo "==> Installing Zergr factory into /opt/zergr..."
if [ ! -d /opt/zergr ]; then
  sudo git clone --depth 1 --branch zergr https://github.com/lorenzo-ulter/zergr.git /opt/zergr
else
  sudo git -C /opt/zergr pull --ff-only
fi
sudo chown -R root:root /opt/zergr
sudo chmod -R a+rX /opt/zergr

echo "==> Installing root-owned privilege-drop wrapper & tightly scoped sudoers..."
sudo install -m 0755 -o root -g root /opt/zergr/factory/zergr-agent-ctl.sh /usr/local/bin/zergr-agent-ctl
echo 'factory-foreman ALL=(root) NOPASSWD: /usr/local/bin/zergr-agent-ctl' | sudo tee /etc/sudoers.d/zergr-factory >/dev/null
sudo chmod 0440 /etc/sudoers.d/zergr-factory
sudo visudo -cf /etc/sudoers.d/zergr-factory

echo "==> Setting up secret & state directories..."
sudo mkdir -p /etc/zergr-factory /var/lib/zergr-factory/workspaces
sudo chown factory-foreman:factory-foreman /etc/zergr-factory /var/lib/zergr-factory
sudo chmod 0700 /etc/zergr-factory
sudo chmod 0751 /var/lib/zergr-factory
sudo chown root:factory-foreman /var/lib/zergr-factory/workspaces
sudo chmod 0751 /var/lib/zergr-factory/workspaces
if [ ! -f /etc/zergr-factory/env ]; then
  sudo cp /opt/zergr/factory/.env.example /etc/zergr-factory/env
  sudo chown factory-foreman:factory-foreman /etc/zergr-factory/env
  sudo chmod 0600 /etc/zergr-factory/env
fi

echo "==> Installing systemd units..."
sudo install -m 0644 /opt/zergr/factory/herdr-core-agent.service /etc/systemd/system/herdr-core-agent.service
sudo install -m 0644 /opt/zergr/factory/zergr-factory.service /etc/systemd/system/zergr-factory.service
sudo systemctl daemon-reload

cat <<'EOF'

==========================================================
Hardened Zergr Factory bootstrap complete!
  1. Join Tailscale with 1-way tag isolation (NO Tailscale SSH):
       sudo tailscale up --ssh=false --hostname=tugruero-factory --advertise-tags=tag:factory
  2. Authorize your SSH public key for factory-agent (for Zergr live view) & ubuntu (admin).
  3. Enable UFW (Tailscale-only SSH inbound + allow VPC DNS 172.31.0.2:53, block private CIDRs + IMDS).
  4. Authenticate Claude/Codex as factory-agent:
       sudo -u factory-agent -H claude login
  5. Configure /etc/zergr-factory/env (Linear key, ALLOWED_AUTHORS, fine-grained GH_TOKEN, TEST_CMD)
     and clone your target repo into /var/lib/zergr-factory/repo as factory-foreman.
  6. Enable services:
       sudo systemctl enable --now herdr-core-agent zergr-factory
==========================================================
EOF
