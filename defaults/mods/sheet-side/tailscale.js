import { exec, hc } from "herdr";

const MOBILE_OS = new Set(["android", "ios"]);

/**
 * Discovers desktop/server peers on the local Tailnet via `tailscale status --json`.
 * Returns [] silently if Tailscale is not installed or not running.
 */
export async function tailscalePeers() {
  try {
    const r = await exec("tailscale", ["status", "--json"], { timeout: 5000 });
    if (r.code !== 0) return [];
    const data = JSON.parse(r.stdout);
    if (data.BackendState !== "Running") return [];
    const selfId = data.Self?.ID;
    const peers = [];
    for (const p of Object.values(data.Peer ?? {})) {
      if (!p || p.ID === selfId) continue;
      const os = String(p.OS ?? "").toLowerCase();
      if (MOBILE_OS.has(os)) continue;
      const dns = String(p.DNSName ?? "").replace(/\.$/, "");
      const ip = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs[0] ?? "" : "";
      const shortDns = dns ? dns.split(".")[0] : "";
      const name = shortDns || String(p.HostName ?? "").trim() || ip;
      if (!name || (!dns && !ip)) continue;
      peers.push({
        name,
        dns: dns || ip,
        ip,
        os,
        online: Boolean(p.Online),
      });
    }
    return peers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function findTailscaleMatch(peer, coreList) {
  const keys = new Set([peer.name, peer.dns, peer.ip].filter(Boolean).map(s => s.toLowerCase()));
  return (coreList ?? []).find(m =>
    [m.name, m.target, m.host].filter(Boolean).some(v => keys.has(String(v).toLowerCase()))
  ) ?? null;
}

export async function addTailscalePeer(peer) {
  const via = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${peer.dns}`;
  const r = await hc(["machine", "add", "--via", via, "--name", peer.name, "--install", "--json"])
    .catch(e => ({ code: 1, stderr: String(e), stdout: "" }));
  if (r.code === 0) return { ok: true };
  let why = null;
  try {
    why = JSON.parse(r.stdout || r.stderr).error ?? { message: (r.stderr || r.stdout).trim() };
  } catch {
    why = { message: (r.stderr || r.stdout || "couldn't connect").trim() };
  }
  const message = why?.message || "couldn't connect";
  const interactive = ["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"].includes(why?.kind)
    || /password|passphrase|host key|permission denied|login/i.test(message);
  return { ok: false, message, interactive };
}
