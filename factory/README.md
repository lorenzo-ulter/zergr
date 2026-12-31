# Zergr Software Factory (Hardened Two-User Architecture)

Headless Linear-driven software factory designed for an AWS EC2 Ubuntu 24.04 instance (`t3.large` or `m7i.xlarge`) connected to your local **Zergr** app over **Tailscale**.

## Security Architecture

- **Two isolated Linux users:**
  - `factory-foreman`: owns `/etc/zergr-factory/env` (`0600`), `/var/lib/zergr-factory/repo` (`0700`), `LINEAR_API_KEY`, and a repo-scoped fine-grained `GH_TOKEN`. Runs `worker.js`, fetches git objects with `core.hooksPath=/dev/null`, refuses to push anything except `feat/*`, and opens PRs.
  - `factory-agent`: unprivileged (no sudo, no Linear/GitHub tokens, cannot read `/etc/zergr-factory/env` or foreman's repo). Owns `herdr-core` (`hc`), workspaces, and runs `claude`/`codex` + `TEST_CMD`.
- **Network isolation:** AWS Security Group has **zero inbound rules**, Tailscale runs with `--ssh=false --advertise-tags=tag:factory` + a 1-way Tailscale ACL (your PC → VPS allowed, VPS → your PC blocked), UFW allows SSH only on `tailscale0` and blocks outbound RFC1918/IMDS (while preserving VPC DNS `172.31.0.2:53`), and IMDSv2 hop limit is set to `1`.
- **Fail-closed authorization:** `ALLOWED_AUTHORS` is required; unauthorized Linear users/commenters are ignored.
- **Verification gate:** `TEST_CMD` runs after the Builder AND is re-run after Reviewer edits before pushing. Failed runs transition to `Blocked`.

## Setup

1. Run [bootstrap-aws.sh](./bootstrap-aws.sh) on Ubuntu 24.04 LTS.
2. Join Tailscale with `--ssh=false --advertise-tags=tag:factory` (after declaring `tag:factory` and 1-way `grants` in Tailscale Admin).
3. Authenticate `claude` or `codex` as `factory-agent` (`sudo -u factory-agent -H claude login`).
4. Populate `/etc/zergr-factory/env` (`LINEAR_API_KEY`, `ALLOWED_AUTHORS`, fine-grained `GH_TOKEN`, `TEST_CMD`, `LINEAR_LABEL`) directly on the server.
5. Enable `herdr-core-agent` and `zergr-factory`:
   ```bash
   sudo systemctl enable --now herdr-core-agent zergr-factory
   journalctl -u zergr-factory -f
   ```
