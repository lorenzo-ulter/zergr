#!/usr/bin/env node
// Zergr Factory Foreman: polls Linear, dispatches isolated workspaces to the
// unprivileged factory-agent user (via zergr-agent-ctl + herdr-core), enforces
// test-after-review gates, pushes ONLY feat/* branches, and handles Linear feedback.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LinearClient, isBotComment } from "./linear.js";

const execFileAsync = promisify(execFile);

function loadDotEnv(file) {
  if (!file || !fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

const defaultEnvPath = process.env.ZERGR_FACTORY_ENV
  || (fs.existsSync("/etc/zergr-factory/env") ? "/etc/zergr-factory/env" : path.join(path.dirname(new URL(import.meta.url).pathname), ".env"));
loadDotEnv(defaultEnvPath);

const cfg = {
  apiKey: process.env.LINEAR_API_KEY,
  teamKey: process.env.LINEAR_TEAM_KEY,
  readyState: process.env.LINEAR_READY_STATE || "Todo",
  inProgressState: process.env.LINEAR_IN_PROGRESS_STATE || "In Progress",
  reviewState: process.env.LINEAR_REVIEW_STATE || "In Review",
  blockedState: process.env.LINEAR_BLOCKED_STATE || "Blocked",
  label: process.env.LINEAR_LABEL ?? "zergr",
  allowedAuthors: (process.env.ALLOWED_AUTHORS || "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(Boolean),
  repoDir: path.resolve(process.env.REPO_DIR || "/var/lib/zergr-factory/repo"),
  stateFile: path.resolve(process.env.STATE_FILE || "/var/lib/zergr-factory/state.json"),
  baseBranch: process.env.BASE_BRANCH || "main",
  agentCli: process.env.AGENT_CLI || "claude", // "claude" | "codex"
  setupCmd: process.env.SETUP_CMD || "",
  testCmd: process.env.TEST_CMD || "",
  workspaceEnvFile: process.env.WORKSPACE_ENV_FILE || "",
  agentCtl: process.env.AGENT_CTL ?? (fs.existsSync("/usr/local/bin/zergr-agent-ctl") ? "sudo:/usr/local/bin/zergr-agent-ctl" : ""),
  maxParallel: Math.max(1, Number(process.env.MAX_PARALLEL || 1)),
  maxFixRounds: Math.max(0, Number(process.env.MAX_FIX_ROUNDS || 2)),
  agentTimeoutSec: Math.max(60, Number(process.env.AGENT_TIMEOUT_SEC || 1200)),
  testTimeoutSec: Math.max(30, Number(process.env.TEST_TIMEOUT_SEC || 600)),
  pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC || 30)),
  previewUrlTemplate: process.env.PREVIEW_URL_TEMPLATE || "",
  useHerdrCore: process.env.USE_HERDR_CORE !== "0",
  pruneDays: Math.max(1, Number(process.env.PRUNE_WORKSPACES_DAYS || 7)),
};

const FORBIDDEN_BRANCHES = new Set(["main", "master", "production", "prod", "staging", "develop"]);
const activeRuns = new Set();
let isPolling = false;
let linear;
let teamStates;

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36) || "task";
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "");
}

function safeTicketKey(identifier) {
  return String(identifier || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function isAllowedAuthor(person) {
  if (cfg.allowedAuthors.includes("*")) return true;
  if (!person) return false;
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim().toLowerCase();
  return (email && cfg.allowedAuthors.includes(email)) || (name && cfg.allowedAuthors.includes(name));
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(cfg.stateFile, "utf8"));
    return parsed && typeof parsed.tickets === "object" ? parsed : { tickets: {} };
  } catch {
    return { tickets: {} };
  }
}

function updateState(mutator) {
  const state = readState();
  mutator(state);
  fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true });
  const tmp = `${cfg.stateFile}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, cfg.stateFile);
  return state;
}

// Sanitized environment for local (single-user) fallback subprocesses: strips foreman secrets.
function sanitizedEnv() {
  const env = { ...process.env };
  delete env.LINEAR_API_KEY;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

async function run(cmd, args, opts = {}) {
  try {
    const res = await execFileAsync(cmd, args, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: opts.timeout ?? 15 * 60 * 1000,
      ...opts,
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(err.message || err),
    };
  }
}

function runWithStdin(cmd, args, stdinText, opts = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, opts.timeout ?? 60_000);
    child.stdout.on("data", d => { stdout += d.toString(); });
    child.stderr.on("data", d => { stderr += d.toString(); });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on("error", err => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: String(err.message || err) });
    });
    child.stdin.end(stdinText);
  });
}

function ctlCmd(subArgs) {
  if (!cfg.agentCtl) return null;
  if (cfg.agentCtl.startsWith("sudo:")) {
    return ["sudo", ["-n", cfg.agentCtl.slice(5), ...subArgs]];
  }
  return [cfg.agentCtl, subArgs];
}

async function runCtl(subArgs, opts = {}) {
  const spec = ctlCmd(subArgs);
  if (!spec) throw new Error("AGENT_CTL not configured");
  return run(spec[0], spec[1], opts);
}

async function runHc(hcArgs, opts = {}) {
  if (cfg.agentCtl) {
    return runCtl(["hc", ...hcArgs], opts);
  }
  return run("hc", hcArgs, { ...opts, env: sanitizedEnv() });
}

function stateId(name) {
  const s = teamStates.get(name.toLowerCase());
  if (!s) throw new Error(`Linear state "${name}" not found in team ${cfg.teamKey}`);
  return s.id;
}

function assertSafeFeatureBranch(branch) {
  const b = String(branch || "");
  if (FORBIDDEN_BRANCHES.has(b.toLowerCase()) || !/^feat\/[a-z0-9][a-z0-9._/-]{1,80}$/.test(b)) {
    throw new Error(`Refusing unsafe branch name: "${b}"`);
  }
}

async function prepareWorkspace({ identifier, title, pinnedBranch }) {
  const idKey = safeTicketKey(identifier);
  const branch = pinnedBranch || `feat/${idKey}-${slugify(title)}`;
  assertSafeFeatureBranch(branch);

  // Foreman updates its private master repo (never runs repo hooks; uses GH_TOKEN via gh credential helper)
  const fetchRes = await run(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "fetch", "origin", cfg.baseBranch],
    { cwd: cfg.repoDir },
  );
  if (fetchRes.code !== 0) {
    throw new Error(`git fetch origin ${cfg.baseBranch} failed: ${fetchRes.stderr.trim()}`);
  }

  // Ensure local branch exists in foreman repo
  const branchExists = (await run("git", ["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: cfg.repoDir })).code === 0;
  if (!branchExists) {
    const mk = await run("git", ["branch", branch, `origin/${cfg.baseBranch}`], { cwd: cfg.repoDir });
    if (mk.code !== 0) throw new Error(`git branch ${branch} failed: ${mk.stderr.trim()}`);
  }

  if (cfg.agentCtl) {
    // Export a credential-free git bundle and let zergr-agent-ctl seed the agent-owned workspace
    const bundlePath = path.join(os.tmpdir(), `zergr-seed-${idKey}-${process.pid}.bundle`);
    try {
      const bnd = await run("git", ["bundle", "create", bundlePath, branch], { cwd: cfg.repoDir });
      if (bnd.code !== 0) throw new Error(`git bundle create failed: ${bnd.stderr.trim()}`);
      const seedArgs = ["seed", idKey, bundlePath, branch];
      if (cfg.workspaceEnvFile) seedArgs.push(cfg.workspaceEnvFile);
      const seeded = await runCtl(seedArgs, { timeout: 120_000 });
      if (seeded.code !== 0) throw new Error(`workspace seed failed: ${seeded.stderr.trim()}`);
      return { dir: seeded.stdout.trim().split("\n").pop(), branch, idKey };
    } finally {
      fs.rmSync(bundlePath, { force: true });
    }
  }

  // Single-user local mode (used for local smoke tests)
  const localWorkspaces = path.join(path.dirname(cfg.stateFile), "workspaces");
  const dir = path.join(localWorkspaces, idKey);
  fs.mkdirSync(localWorkspaces, { recursive: true });
  if (!fs.existsSync(path.join(dir, ".git"))) {
    const cl = await run("git", ["clone", "--no-hardlinks", cfg.repoDir, dir]);
    if (cl.code !== 0) throw new Error(`local clone failed: ${cl.stderr.trim()}`);
    await run("git", ["remote", "remove", "origin"], { cwd: dir });
    await run("git", ["checkout", "-B", branch], { cwd: dir });
  }
  return { dir, branch, idKey };
}

function buildAgentPrompt({ issue, feedback, failureOutput, role }) {
  const base = [
    `Linear Ticket: ${issue.identifier} — ${issue.title}`,
    `URL: ${issue.url}`,
    "",
    "Description:",
    issue.description || "(no description)",
    "",
    "Instructions:",
    "- First read `.zergr/context/INDEX.md` if it exists for project context and skills.",
    "- Keep changes clean, minimal, and production-ready.",
    "- Do NOT attempt to git push or open PRs; the foreman handles pushing and PR creation.",
    "- Do NOT create or commit secrets, `.env` files, or private keys.",
  ];
  if (role === "builder" && !feedback) {
    base.push("- Implement the ticket completely and verify locally before finishing.");
  }
  if (role === "builder" && feedback) {
    base.push("", "NEW USER FEEDBACK TO APPLY:", feedback, "- Address every point in the feedback and verify.");
  }
  if (role === "fixer") {
    base.push("", "TESTS/BUILD FAILED. Fix these exact errors:", "```", failureOutput.slice(-6000), "```");
  }
  if (role === "reviewer") {
    base.push(
      "",
      "You are the Verifier/Reviewer agent.",
      "- Inspect `git diff` and recent commits on this branch for bugs, security flaws, or regressions.",
      "- Fix any real issues you find.",
      "- End your final message with a concise 3-5 bullet summary of what changed and how to test it.",
    );
  }
  return base.join("\n");
}

function parseJsonSafe(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const lines = text.split("\n").reverse();
  for (const line of lines) {
    try { return JSON.parse(line.trim()); } catch {}
  }
  return null;
}

async function runInAgentTerminal({ dir, idKey, role, shellCmd, timeoutSec }) {
  if (cfg.useHerdrCore) {
    const name = `fac-${idKey}-${role}`.slice(0, 32).replace(/[^a-z0-9_-]/g, "-");
    const launch = await runHc(["run", "--bg", "--json", "--name", name, "--cwd", dir, "--", "bash", "-lc", shellCmd], { timeout: 30_000 });
    if (launch.code !== 0) {
      throw new Error(`hc run failed (exit ${launch.code}): ${launch.stderr.trim() || launch.stdout.trim()}`);
    }
    const launched = parseJsonSafe(launch.stdout);
    const termId = launched?.address;
    if (!termId) {
      throw new Error(`hc run returned unparseable output: ${launch.stdout.trim().slice(0, 200)}`);
    }
    log(`[${idKey}] spawned ${role} in herdr-core terminal ${termId}`);
    try {
      const waitRes = await runHc(["wait", "--json", "--timeout", String(timeoutSec), termId], {
        timeout: (timeoutSec + 30) * 1000,
      });
      const waited = parseJsonSafe(waitRes.stdout);
      const readRes = await runHc(["read", termId], { timeout: 30_000 });
      const cleanOut = stripAnsi(readRes.stdout);

      if (waitRes.code !== 0 || !waited) {
        await runHc(["kill", termId]).catch(() => {});
        return { code: 1, output: cleanOut, reason: `hc wait failed (exit ${waitRes.code}): ${waitRes.stderr.trim()}` };
      }
      if (!waited.ended) {
        await runHc(["kill", termId]).catch(() => {});
        return { code: 124, output: cleanOut, reason: `timed out after ${timeoutSec}s (reason: ${waited.reason})` };
      }
      const exitCode = typeof waited.exit_code === "number" ? waited.exit_code : 1;
      return { code: exitCode, output: cleanOut, reason: waited.reason || "exit" };
    } finally {
      await runHc(["rm", termId]).catch(() => {});
    }
  }

  // Non-hc fallback (only used when USE_HERDR_CORE=0 in local testing)
  const res = await run("bash", ["-lc", shellCmd], {
    cwd: dir,
    env: sanitizedEnv(),
    timeout: timeoutSec * 1000,
  });
  return { code: res.code, output: stripAnsi(res.stdout + "\n" + res.stderr), reason: "exit" };
}

async function runAgentStep({ dir, idKey, role, prompt }) {
  let promptPath;
  if (cfg.agentCtl) {
    const spec = ctlCmd(["write-prompt", idKey, role]);
    const wr = await runWithStdin(spec[0], spec[1], prompt);
    if (wr.code !== 0) throw new Error(`write-prompt failed: ${wr.stderr.trim()}`);
    promptPath = wr.stdout.trim();
  } else {
    const pdir = path.join(os.tmpdir(), "zergr-factory-prompts");
    fs.mkdirSync(pdir, { recursive: true });
    promptPath = path.join(pdir, `${idKey}-${role}-${process.pid}.txt`);
    fs.writeFileSync(promptPath, prompt, { mode: 0o600 });
  }

  const quotedPath = `'${promptPath.replace(/'/g, "'\\''")}'`;
  const shellCmd = cfg.agentCli === "codex"
    ? `codex exec --dangerously-bypass-approvals-and-sandbox - < ${quotedPath}`
    : `claude --dangerously-skip-permissions -p - < ${quotedPath}`;

  try {
    const res = await runInAgentTerminal({
      dir,
      idKey,
      role,
      shellCmd,
      timeoutSec: cfg.agentTimeoutSec,
    });
    if (res.code !== 0) {
      throw new Error(`Agent step "${role}" failed (exit ${res.code}: ${res.reason}): ${res.output.slice(-600)}`);
    }
    return res;
  } finally {
    if (cfg.agentCtl) {
      await runCtl(["rm-prompt", promptPath]).catch(() => {});
    } else {
      fs.rmSync(promptPath, { force: true });
    }
  }
}

async function runWorkspaceCommand({ dir, idKey, role, command, timeoutSec }) {
  return runInAgentTerminal({
    dir,
    idKey,
    role,
    shellCmd: command,
    timeoutSec,
  });
}

async function ensureWorkspaceDeps({ dir, idKey }) {
  if (cfg.setupCmd) {
    log(`[${idKey}] running SETUP_CMD`);
    const res = await runWorkspaceCommand({ dir, idKey, role: "setup", command: cfg.setupCmd, timeoutSec: cfg.testTimeoutSec });
    if (res.code !== 0) throw new Error(`SETUP_CMD failed (exit ${res.code}): ${res.output.slice(-600)}`);
    return;
  }
  // Auto-install JS deps if package-lock.json exists and node_modules is absent
  const autoCmd = 'if [ -f package-lock.json ] && [ ! -d node_modules ]; then npm ci --no-audit --no-fund; elif [ -f pnpm-lock.yaml ] && [ ! -d node_modules ]; then pnpm install --frozen-lockfile; fi';
  const res = await runWorkspaceCommand({ dir, idKey, role: "deps", command: autoCmd, timeoutSec: cfg.testTimeoutSec });
  if (res.code !== 0) throw new Error(`Dependency bootstrap failed (exit ${res.code}): ${res.output.slice(-600)}`);
}

async function runTestsWithFixLoop({ dir, idKey, issue, stage }) {
  if (!cfg.testCmd) return { ran: false, passed: false };
  for (let round = 0; round <= cfg.maxFixRounds; round++) {
    log(`[${idKey}] running TEST_CMD (${stage} round ${round})`);
    const check = await runWorkspaceCommand({
      dir,
      idKey,
      role: `${stage}-test-${round}`,
      command: cfg.testCmd,
      timeoutSec: cfg.testTimeoutSec,
    });
    if (check.code === 0) return { ran: true, passed: true };
    if (round < cfg.maxFixRounds) {
      await runAgentStep({
        dir,
        idKey,
        role: `${stage}-fix-${round + 1}`,
        prompt: buildAgentPrompt({ issue, failureOutput: check.output, role: "fixer" }),
      });
    } else {
      throw new Error(`TEST_CMD failed after ${cfg.maxFixRounds} fix round(s) during ${stage}:\n${check.output.slice(-800)}`);
    }
  }
  return { ran: true, passed: false };
}

async function commitPushAndOpenPr({ dir, idKey, branch, issue, summary }) {
  assertSafeFeatureBranch(branch);
  const commitMsg = `${issue.identifier}: ${issue.title}`;

  // 1. Commit safely inside agent workspace (never stages .env / keys)
  if (cfg.agentCtl) {
    const cm = await runCtl(["commit", idKey, commitMsg], { timeout: 120_000 });
    if (cm.code !== 0) throw new Error(`workspace commit failed: ${cm.stderr.trim()}`);
  } else {
    const cm = await run("bash", ["-ceu", `
      git -c core.hooksPath=/dev/null add -A
      for pat in ".env" ".env.*" "*.pem" "*.key" "id_rsa*" ".zergr-prompt.txt"; do
        git -c core.hooksPath=/dev/null reset -q -- "$pat" 2>/dev/null || true
      done
      if [ -n "$(git -c core.hooksPath=/dev/null diff --cached --name-only)" ]; then
        git -c core.hooksPath=/dev/null -c user.name="Zergr Factory" -c user.email="factory@tugruero.local" commit -m "$1"
      fi
    `, "_", commitMsg], { cwd: dir });
    if (cm.code !== 0) throw new Error(`local commit failed: ${cm.stderr.trim()}`);
  }

  // 2. Foreman pulls ONLY git objects via a clean bundle exported by factory-agent (never touches agent .git)
  let fetchSource = dir;
  let exportBundle = null;
  try {
    if (cfg.agentCtl) {
      exportBundle = path.join(os.tmpdir(), `zergr-export-${idKey}-${process.pid}.bundle`);
      const exp = await runCtl(["export-bundle", idKey, exportBundle], { timeout: 120_000 });
      if (exp.code !== 0) throw new Error(`workspace export-bundle failed: ${exp.stderr.trim()}`);
      fetchSource = exportBundle;
    }
    const pull = await run(
      "git",
      ["-c", "core.hooksPath=/dev/null", "fetch", fetchSource, `HEAD:refs/heads/${branch}`],
      { cwd: cfg.repoDir },
    );
    if (pull.code !== 0) throw new Error(`foreman fetch from workspace failed: ${pull.stderr.trim()}`);
  } finally {
    if (exportBundle) fs.rmSync(exportBundle, { force: true });
  }

  // 3. Refuse empty PRs (0 commits ahead of baseBranch)
  const ahead = await run("git", ["rev-list", "--count", `origin/${cfg.baseBranch}..refs/heads/${branch}`], { cwd: cfg.repoDir });
  if (ahead.code !== 0 || Number(ahead.stdout.trim()) === 0) {
    throw new Error(`No commits produced ahead of origin/${cfg.baseBranch}; refusing to push an empty PR.`);
  }

  // 4. Push strictly feat/* branch from foreman repo (hooks disabled; uses GH_TOKEN via gh credential helper)
  const push = await run(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`],
    { cwd: cfg.repoDir },
  );
  if (push.code !== 0) throw new Error(`git push failed: ${push.stderr.trim()}`);

  // 5. Open or reuse GitHub PR
  const existing = await run("gh", ["pr", "list", "--head", branch, "--json", "url", "--jq", ".[0].url"], { cwd: cfg.repoDir });
  let prUrl = existing.code === 0 ? existing.stdout.trim() : "";
  if (!prUrl) {
    const body = [
      `Linear: ${issue.url}`,
      "",
      "## Summary",
      summary || `Automated implementation for ${issue.identifier}.`,
    ].join("\n");
    const pr = await run("gh", [
      "pr", "create",
      "--base", cfg.baseBranch,
      "--head", branch,
      "--title", `${issue.identifier}: ${issue.title}`,
      "--body", body,
    ], { cwd: cfg.repoDir });
    if (pr.code !== 0 || !pr.stdout.trim()) {
      throw new Error(`gh pr create failed (exit ${pr.code}): ${pr.stderr.trim()}`);
    }
    prUrl = pr.stdout.trim();
  }
  const previewUrl = cfg.previewUrlTemplate
    ? cfg.previewUrlTemplate.replace("{branch}", branch.replace(/[^a-z0-9-]/gi, "-"))
    : "";
  return { prUrl, previewUrl };
}

async function processTicket(issue, feedback = null, latestCommentAt = null) {
  const id = issue.identifier;
  activeRuns.add(id);
  const runStartedAt = new Date().toISOString();
  const prev = readState().tickets[id] ?? {};

  try {
    log(`[${id}] starting ${feedback ? "feedback iteration" : "new ticket"}: ${issue.title}`);
    await linear.setIssueState(issue.id, stateId(cfg.inProgressState));
    await linear.addComment(
      issue.id,
      feedback
        ? `**Zergr Factory** picked up your feedback and is updating \`${prev.branch || id}\`…`
        : `**Zergr Factory** started building **${id}** in an isolated workspace…`,
    );

    const { dir, branch, idKey } = await prepareWorkspace({
      identifier: id,
      title: issue.title,
      pinnedBranch: prev.branch || null,
    });

    // Persist pinned branch immediately so renames mid-run or crash recovery keep it
    updateState(s => {
      s.tickets[id] = {
        ...(s.tickets[id] ?? {}),
        issueId: issue.id,
        idKey,
        branch,
        dir,
        status: "in_progress",
        updatedAt: runStartedAt,
      };
    });

    // 1. Bootstrap dependencies in new workspace
    await ensureWorkspaceDeps({ dir, idKey });

    // 2. Builder agent
    await runAgentStep({
      dir,
      idKey,
      role: "builder",
      prompt: buildAgentPrompt({ issue, feedback, role: "builder" }),
    });

    // 3. Verify after builder
    await runTestsWithFixLoop({ dir, idKey, issue, stage: "build" });

    // 4. Reviewer agent
    const review = await runAgentStep({
      dir,
      idKey,
      role: "reviewer",
      prompt: buildAgentPrompt({ issue, role: "reviewer" }),
    });
    const summary = review.output.trim().split("\n").slice(-20).join("\n");

    // 5. Re-verify AFTER reviewer edits (never push broken reviewer changes!)
    const finalTest = await runTestsWithFixLoop({ dir, idKey, issue, stage: "postrev" });

    // 6. Commit, push feat/*, open PR (foreman only)
    const { prUrl, previewUrl } = await commitPushAndOpenPr({ dir, idKey, branch, issue, summary });

    // 7. Report back to Linear (record watermark as latest handled comment or runStartedAt so mid-run comments aren't lost!)
    const testNote = finalTest.ran
      ? "- **Verification:** `TEST_CMD` passed (including post-review check)."
      : "- **Verification:** No `TEST_CMD` configured (**untested** — review carefully).";
    const commentLines = [
      `**Zergr Factory** finished **${id}** — ready for your review.`,
      "",
      `- **Branch:** \`${branch}\``,
      `- **PR:** ${prUrl}`,
      ...(previewUrl ? [`- **Preview:** ${previewUrl}`] : []),
      testNote,
      "",
      "Reply to this ticket with any changes you want and the factory will iterate automatically.",
    ];
    await linear.addComment(issue.id, commentLines.join("\n"));
    await linear.setIssueState(issue.id, stateId(cfg.reviewState));

    const handledWatermark = latestCommentAt || runStartedAt;
    updateState(s => {
      s.tickets[id] = {
        issueId: issue.id,
        idKey,
        branch,
        dir,
        prUrl,
        status: "in_review",
        lastHandledAt: handledWatermark,
        updatedAt: new Date().toISOString(),
      };
    });
    log(`[${id}] moved to ${cfg.reviewState} (${prUrl})`);
  } catch (err) {
    const msg = String(err?.message || err);
    log(`[${id}] ERROR:`, msg);
    await linear.addComment(
      issue.id,
      `**Zergr Factory blocked on ${id}:**\n\`\`\`\n${msg.slice(0, 1500)}\n\`\`\``,
    ).catch(() => {});
    if (teamStates.has(cfg.blockedState.toLowerCase())) {
      await linear.setIssueState(issue.id, stateId(cfg.blockedState)).catch(() => {});
    }
    updateState(s => {
      s.tickets[id] = {
        ...(s.tickets[id] ?? {}),
        issueId: issue.id,
        status: "blocked",
        lastError: msg.slice(0, 500),
        updatedAt: new Date().toISOString(),
      };
    });
  } finally {
    activeRuns.delete(id);
  }
}

async function pruneOldWorkspaces(activeTicketIds) {
  const cutoff = Date.now() - cfg.pruneDays * 86400 * 1000;
  const state = readState();
  for (const [id, rec] of Object.entries(state.tickets)) {
    if (activeRuns.has(id) || activeTicketIds.has(id)) continue;
    const ts = Date.parse(rec.updatedAt || "") || 0;
    if (!ts || ts > cutoff) continue;
    if (rec.idKey) {
      log(`[${id}] pruning stale workspace (${rec.idKey})`);
      if (cfg.agentCtl) await runCtl(["prune", rec.idKey]).catch(() => {});
      else if (rec.dir) fs.rmSync(rec.dir, { recursive: true, force: true });
    }
    updateState(s => { delete s.tickets[id]; });
  }
}

async function pollOnce() {
  if (isPolling || activeRuns.size >= cfg.maxParallel) return;
  isPolling = true;
  try {
    const state = readState();
    const seenOpen = new Set();

    // 1. Check In Review tickets for new authorized human feedback comments first
    const reviewIssues = await linear.listIssuesByState({
      teamKey: cfg.teamKey,
      stateName: cfg.reviewState,
      label: cfg.label,
    });
    for (const issue of reviewIssues) {
      seenOpen.add(issue.identifier);
      if (activeRuns.size >= cfg.maxParallel) break;
      if (activeRuns.has(issue.identifier)) continue;
      const rec = state.tickets[issue.identifier];
      if (!rec) continue;
      const humanComments = (issue.comments?.nodes ?? [])
        .filter(c => !isBotComment(c) && c.createdAt > (rec.lastHandledAt || ""))
        .filter(c => {
          const ok = isAllowedAuthor(c.user);
          if (!ok) log(`[${issue.identifier}] ignoring comment from unauthorized author: ${c.user?.email || c.user?.name || "unknown"}`);
          return ok;
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (!humanComments.length) continue;
      const latestAt = humanComments[humanComments.length - 1].createdAt;
      const combined = humanComments.map(c => `${c.user?.name || "User"}: ${c.body}`).join("\n\n");
      processTicket(issue, combined, latestAt);
    }

    // 2. Pick up new Ready tickets from authorized authors
    if (activeRuns.size < cfg.maxParallel) {
      const readyIssues = await linear.listIssuesByState({
        teamKey: cfg.teamKey,
        stateName: cfg.readyState,
        label: cfg.label,
      });
      for (const issue of readyIssues) {
        seenOpen.add(issue.identifier);
        if (activeRuns.size >= cfg.maxParallel) break;
        if (activeRuns.has(issue.identifier)) continue;
        if (!isAllowedAuthor(issue.creator) && !isAllowedAuthor(issue.assignee)) {
          log(`[${issue.identifier}] skipping ticket from unauthorized author (${issue.creator?.email || "unknown"})`);
          continue;
        }
        processTicket(issue, null, null);
      }
    }

    await pruneOldWorkspaces(seenOpen);
  } finally {
    isPolling = false;
  }
}

async function main() {
  if (!cfg.apiKey || !cfg.teamKey) {
    console.error("Missing LINEAR_API_KEY or LINEAR_TEAM_KEY.");
    process.exit(1);
  }
  if (!cfg.allowedAuthors.length) {
    console.error("ALLOWED_AUTHORS is empty (fail-closed). Set ALLOWED_AUTHORS=you@domain.com in env.");
    process.exit(1);
  }
  linear = new LinearClient(cfg.apiKey);
  const { team, states } = await linear.getTeamStates(cfg.teamKey);
  teamStates = states;
  log(`Zergr Factory online for Linear team ${team.key} (${team.name})`);
  log(`Repo: ${cfg.repoDir} | Base: ${cfg.baseBranch} | Max parallel: ${cfg.maxParallel} | Agent: ${cfg.agentCli} | Label: ${cfg.label || "(none)"} | Allowed authors: ${cfg.allowedAuthors.join(", ")}`);

  await pollOnce();
  setInterval(() => {
    pollOnce().catch(err => log("Poll error:", err.message || err));
  }, cfg.pollSec * 1000);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
