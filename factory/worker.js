#!/usr/bin/env node
// Zergr Factory Foreman: polls Linear, runs isolated worktree swarms inside
// herdr-core (visible live in Zergr over Tailscale), verifies tests, opens PRs,
// and handles user feedback comments on In Review tickets.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { LinearClient, isBotComment } from "./linear.js";

const execFileAsync = promisify(execFile);

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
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

loadDotEnv(path.join(path.dirname(new URL(import.meta.url).pathname), ".env"));

const cfg = {
  apiKey: process.env.LINEAR_API_KEY,
  teamKey: process.env.LINEAR_TEAM_KEY,
  readyState: process.env.LINEAR_READY_STATE || "Todo",
  inProgressState: process.env.LINEAR_IN_PROGRESS_STATE || "In Progress",
  reviewState: process.env.LINEAR_REVIEW_STATE || "In Review",
  label: process.env.LINEAR_LABEL || "",
  repoDir: path.resolve(process.env.REPO_DIR || process.cwd()),
  baseBranch: process.env.BASE_BRANCH || "main",
  agentCli: process.env.AGENT_CLI || "claude", // "claude" | "codex"
  testCmd: process.env.TEST_CMD || "",
  maxParallel: Math.max(1, Number(process.env.MAX_PARALLEL || 1)),
  maxFixRounds: Math.max(0, Number(process.env.MAX_FIX_ROUNDS || 2)),
  pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC || 30)),
  previewUrlTemplate: process.env.PREVIEW_URL_TEMPLATE || "", // e.g. https://{branch}.preview.example.com
  useHerdrCore: process.env.USE_HERDR_CORE !== "0",
};

const STATE_FILE = path.join(cfg.repoDir, ".zergr", "factory-state.json");
const WORKTREES_DIR = path.join(cfg.repoDir, ".zergr", "worktrees");

const activeRuns = new Set();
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

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { tickets: {} };
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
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

function stateId(name) {
  const s = teamStates.get(name.toLowerCase());
  if (!s) throw new Error(`Linear state "${name}" not found in team ${cfg.teamKey}`);
  return s.id;
}

async function ensureWorktree(identifier, title) {
  const branch = `feat/${identifier.toLowerCase()}-${slugify(title)}`;
  const dir = path.join(WORKTREES_DIR, identifier.toLowerCase());
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });

  await run("git", ["fetch", "origin", cfg.baseBranch], { cwd: cfg.repoDir });

  if (fs.existsSync(path.join(dir, ".git"))) {
    return { dir, branch };
  }
  const branchExists = (await run("git", ["rev-parse", "--verify", branch], { cwd: cfg.repoDir })).code === 0;
  const args = branchExists
    ? ["worktree", "add", dir, branch]
    : ["worktree", "add", "-b", branch, dir, `origin/${cfg.baseBranch}`];
  const res = await run("git", args, { cwd: cfg.repoDir });
  if (res.code !== 0) throw new Error(`git worktree add failed: ${res.stderr}`);
  return { dir, branch };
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
    "- Do NOT push or open PRs yourself; the factory handles git push & PR creation.",
  ];
  if (role === "builder" && !feedback) {
    base.push("- Implement the ticket completely and run relevant checks/tests before finishing.");
  }
  if (role === "builder" && feedback) {
    base.push("", "NEW USER FEEDBACK TO APPLY:", feedback, "- Address every point in the feedback and verify.");
  }
  if (role === "fixer") {
    base.push("", "TESTS/BUILD FAILED. Fix these errors:", "```", failureOutput.slice(-6000), "```");
  }
  if (role === "reviewer") {
    base.push(
      "",
      "You are the Verifier/Reviewer agent.",
      `- Inspect \`git diff origin/${cfg.baseBranch}\` for bugs, security issues, missing edge cases, or dead code.`,
      "- Fix any real issues you find.",
      "- End your final message with a concise 3-5 bullet summary of what changed and how the user should test it.",
    );
  }
  return base.join("\n");
}

async function runAgentStep({ dir, identifier, role, prompt }) {
  const promptFile = path.join(dir, ".zergr-prompt.txt");
  fs.writeFileSync(promptFile, prompt);

  const shellCmd = cfg.agentCli === "codex"
    ? `codex exec --full-auto "$(cat .zergr-prompt.txt)"`
    : `claude --dangerously-skip-permissions -p "$(cat .zergr-prompt.txt)"`;

  try {
    if (cfg.useHerdrCore) {
      const hasHc = (await run("which", ["hc"])).code === 0;
      if (hasHc) {
        const name = `factory-${identifier.toLowerCase()}-${role}`;
        const launch = await run("hc", ["run", "--bg", "--name", name, "--cwd", dir, "bash", "-lc", shellCmd], { cwd: dir });
        if (launch.code === 0) {
          const termId = launch.stdout.trim().split(/\s+/).pop();
          log(`[${identifier}] spawned ${role} in herdr-core terminal ${termId}`);
          await run("hc", ["wait", termId], { cwd: dir, timeout: 30 * 60 * 1000 });
          const out = await run("hc", ["read", termId], { cwd: dir });
          return { code: 0, output: out.stdout };
        }
      }
    }
    log(`[${identifier}] running ${role} directly via ${cfg.agentCli}`);
    const res = await run("bash", ["-lc", shellCmd], { cwd: dir, timeout: 30 * 60 * 1000 });
    return { code: res.code, output: res.stdout + "\n" + res.stderr };
  } finally {
    fs.rmSync(promptFile, { force: true });
  }
}

async function commitAndOpenPr({ dir, branch, issue, summary }) {
  await run("git", ["add", "-A"], { cwd: dir });
  const status = await run("git", ["status", "--porcelain"], { cwd: dir });
  if (status.stdout.trim()) {
    await run("git", ["commit", "-m", `${issue.identifier}: ${issue.title}`], { cwd: dir });
  }
  const push = await run("git", ["push", "-u", "origin", branch], { cwd: dir });
  if (push.code !== 0) throw new Error(`git push failed: ${push.stderr}`);

  const existing = await run("gh", ["pr", "list", "--head", branch, "--json", "url", "--jq", ".[0].url"], { cwd: dir });
  let prUrl = existing.stdout.trim();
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
    ], { cwd: dir });
    prUrl = pr.stdout.trim() || "(PR creation failed — check gh auth)";
  }
  const previewUrl = cfg.previewUrlTemplate
    ? cfg.previewUrlTemplate.replace("{branch}", branch.replace(/[^a-z0-9-]/gi, "-"))
    : "";
  return { prUrl, previewUrl };
}

async function processTicket(issue, feedback = null) {
  const id = issue.identifier;
  activeRuns.add(id);
  const state = readState();
  const prev = state.tickets[id] ?? {};

  try {
    log(`[${id}] starting ${feedback ? "feedback iteration" : "new ticket"}: ${issue.title}`);
    await linear.setIssueState(issue.id, stateId(cfg.inProgressState));
    await linear.addComment(
      issue.id,
      feedback
        ? `**Zergr Factory** picked up your feedback and is updating \`${prev.branch || id}\`…`
        : `**Zergr Factory** started building **${id}** in an isolated worktree…`,
    );

    const { dir, branch } = await ensureWorktree(id, issue.title);

    // 1. Builder agent
    await runAgentStep({
      dir,
      identifier: id,
      role: "builder",
      prompt: buildAgentPrompt({ issue, feedback, role: "builder" }),
    });

    // 2. Self-verify + fix loop
    let testsPassed = true;
    let lastTestOut = "";
    if (cfg.testCmd) {
      for (let round = 0; round <= cfg.maxFixRounds; round++) {
        log(`[${id}] running TEST_CMD (round ${round}): ${cfg.testCmd}`);
        const check = await run("bash", ["-lc", cfg.testCmd], { cwd: dir, timeout: 10 * 60 * 1000 });
        if (check.code === 0) {
          testsPassed = true;
          break;
        }
        testsPassed = false;
        lastTestOut = `${check.stdout}\n${check.stderr}`;
        if (round < cfg.maxFixRounds) {
          await runAgentStep({
            dir,
            identifier: id,
            role: `fixer-${round + 1}`,
            prompt: buildAgentPrompt({ issue, failureOutput: lastTestOut, role: "fixer" }),
          });
        }
      }
    }

    // 3. Reviewer agent
    const review = await runAgentStep({
      dir,
      identifier: id,
      role: "reviewer",
      prompt: buildAgentPrompt({ issue, role: "reviewer" }),
    });
    const summary = review.output.trim().split("\n").slice(-20).join("\n");

    // 4. Push + PR
    const { prUrl, previewUrl } = await commitAndOpenPr({ dir, branch, issue, summary });

    // 5. Report back to Linear
    const commentLines = [
      testsPassed
        ? `**Zergr Factory** finished **${id}** — ready for your review.`
        : `**Zergr Factory** pushed **${id}**, but \`TEST_CMD\` still failed after ${cfg.maxFixRounds} fix rounds.`,
      "",
      `- **Branch:** \`${branch}\``,
      `- **PR:** ${prUrl}`,
      ...(previewUrl ? [`- **Preview:** ${previewUrl}`] : []),
      "",
      "Reply to this ticket with any changes you want and the factory will iterate automatically.",
    ];
    await linear.addComment(issue.id, commentLines.join("\n"));
    await linear.setIssueState(issue.id, stateId(cfg.reviewState));

    const freshState = readState();
    freshState.tickets[id] = {
      issueId: issue.id,
      branch,
      dir,
      prUrl,
      lastHandledAt: new Date().toISOString(),
    };
    writeState(freshState);
    log(`[${id}] moved to ${cfg.reviewState} (${prUrl})`);
  } catch (err) {
    log(`[${id}] ERROR:`, err);
    await linear.addComment(issue.id, `**Zergr Factory error:** \`${String(err?.message || err)}\``).catch(() => {});
  } finally {
    activeRuns.delete(id);
  }
}

async function pollOnce() {
  if (activeRuns.size >= cfg.maxParallel) return;

  const state = readState();

  // 1. Check In Review tickets for new human feedback comments first
  const reviewIssues = await linear.listIssuesByState({
    teamKey: cfg.teamKey,
    stateName: cfg.reviewState,
    label: cfg.label,
  });
  for (const issue of reviewIssues) {
    if (activeRuns.size >= cfg.maxParallel) return;
    if (activeRuns.has(issue.identifier)) continue;
    const rec = state.tickets[issue.identifier];
    if (!rec) continue;
    const humanComments = (issue.comments?.nodes ?? [])
      .filter(c => !isBotComment(c) && c.createdAt > (rec.lastHandledAt || ""))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!humanComments.length) continue;
    const combined = humanComments.map(c => `${c.user?.name || "User"}: ${c.body}`).join("\n\n");
    processTicket(issue, combined);
  }

  // 2. Pick up new Ready tickets
  if (activeRuns.size >= cfg.maxParallel) return;
  const readyIssues = await linear.listIssuesByState({
    teamKey: cfg.teamKey,
    stateName: cfg.readyState,
    label: cfg.label,
  });
  for (const issue of readyIssues) {
    if (activeRuns.size >= cfg.maxParallel) break;
    if (activeRuns.has(issue.identifier)) continue;
    processTicket(issue, null);
  }
}

async function main() {
  if (!cfg.apiKey || !cfg.teamKey) {
    console.error("Missing LINEAR_API_KEY or LINEAR_TEAM_KEY. Copy factory/.env.example to factory/.env first.");
    process.exit(1);
  }
  linear = new LinearClient(cfg.apiKey);
  const { team, states } = await linear.getTeamStates(cfg.teamKey);
  teamStates = states;
  log(`Zergr Factory online for Linear team ${team.key} (${team.name})`);
  log(`Repo: ${cfg.repoDir} | Max parallel: ${cfg.maxParallel} | Agent: ${cfg.agentCli} | Poll: ${cfg.pollSec}s`);

  await pollOnce();
  setInterval(() => {
    pollOnce().catch(err => log("Poll error:", err.message || err));
  }, cfg.pollSec * 1000);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
