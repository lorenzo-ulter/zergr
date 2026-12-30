# Zergr Software Factory

Headless Linear-driven software factory designed to run 24/7 on an AWS EC2 Ubuntu 24.04 instance (`t3.large` for sequential backlog, `m7i.xlarge` for parallel bursts) and connect to your local **Zergr** app over **Tailscale**.

## Setup (5 minutes)

1. Launch an AWS EC2 **`t3.large`** (Ubuntu 24.04 LTS, 100 GB `gp3` EBS, security group with **no public SSH**).
2. Run the bootstrap script (via EC2 User Data or SSM/SSH):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/lorenzo-ulter/zergr/zergr/factory/bootstrap-aws.sh | bash
   ```
3. Authenticate on the box:
   ```bash
   sudo tailscale up --ssh --hostname=zergr-factory
   gh auth login
   claude login   # or codex login
   ```
4. Clone your target repo and configure `~/zergr/factory/.env`:
   ```bash
   git clone git@github.com:org/repo.git ~/repos/repo
   nano ~/zergr/factory/.env
   ```
5. Start `herdr-core` + the factory service:
   ```bash
   ~/.local/bin/hc server start
   sudo systemctl enable --now zergr-factory
   journalctl -u zergr-factory -f
   ```

Your cloud box (`zergr-factory`) will appear automatically in **Zergr → Computers** over Tailscale so you can watch or take over any running agent live.
