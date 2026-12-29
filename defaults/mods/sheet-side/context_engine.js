// Zergr Context Engine: tiered project memory (INDEX.md + threads + skills),
// automatic turn distillation, git-exclude wiring, and cross-agent handoffs.

import { exec, hc, notify, panes, readTextFile, shared, spaces } from "herdr";

const CONTEXT_REL = ".zergr/context";
const START_MARK = "<!-- zergr:context:start -->";
const END_MARK = "<!-- zergr:context:end -->";
const MAX_THREADS_IN_INDEX = 8;
const MAX_DECISIONS = 6;
const ARCHIVE_AFTER_MS = 7 * 86400 * 1000;
const AUTO_COOLDOWN_MS = 20000;

const inFlight = new Set();
const lastAutoAt = new Map();

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8ToBase64(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      c = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
    }
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
      + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=")
      + (i + 2 < bytes.length ? B64[n & 63] : "=");
  }
  return out;
}

export function slugify(text, fallback = "thread") {
  const s = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || fallback;
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r/g, "");
}

function isoDate(ms = Date.now()) {
  try { return new Date(ms).toISOString().slice(0, 10); } catch { return ""; }
}

function parseFrontmatter(raw) {
  const text = String(raw ?? "");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[kv[1]] = val;
  }
  return { meta, body: m[2].trim() };
}

function formatFrontmatter(meta, body) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === "") continue;
    const clean = String(v).replace(/\n/g, " ").replace(/"/g, "'");
    lines.push(`${k}: "${clean}"`);
  }
  lines.push("---", "", String(body ?? "").trim(), "");
  return lines.join("\n");
}

async function writeFileSh(path, content, on) {
  const b64 = utf8ToBase64(content);
  const script = 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" | (base64 -d 2>/dev/null || base64 -D) > "$1"';
  const r = await exec("sh", ["-c", script, "sh", path, b64], { on, timeout: 15000 });
  if (r.code !== 0) throw new Error(r.stderr || `failed to write ${path}`);
}

async function listMarkdownFiles(dir, on) {
  const script = '[ -d "$1" ] || exit 0; for f in "$1"/*.md; do [ -f "$f" ] && printf "%s\\n" "$f"; done';
  const r = await exec("sh", ["-c", script, "sh", dir], { on, timeout: 10000 }).catch(() => null);
  if (!r || r.code !== 0) return [];
  return r.stdout.split("\n").map(s => s.trim()).filter(Boolean);
}

async function removeFileSh(path, on) {
  await exec("sh", ["-c", 'rm -f "$1"', "sh", path], { on, timeout: 10000 }).catch(() => null);
}

async function moveFileSh(from, to, on) {
  const script = 'mkdir -p "$(dirname "$2")" && mv -f "$1" "$2"';
  await exec("sh", ["-c", script, "sh", from, to], { on, timeout: 10000 }).catch(() => null);
}

export function spaceFolder(space, allPanes = panes()) {
  if (!space) return "";
  const activeTab = space.tabs?.find(t => t.active) ?? space.tabs?.[0];
  const pane = activeTab && allPanes.find(p => p.tab === activeTab.id && p.cwd);
  return pane?.cwd || space.folder || "";
}

export async function resolveProjectRoot(space, allPanes = panes()) {
  const cwd = spaceFolder(space, allPanes);
  if (!cwd) return null;
  const on = space?.machine ?? null;
  const git = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 6000 }).catch(() => null);
  const root = git?.code === 0 ? git.stdout.trim() : cwd;
  return { root, on, isGit: git?.code === 0 };
}

function agentsPointerBlock() {
  return [
    START_MARK,
    "## Project Context (Zergr)",
    "Read `.zergr/context/INDEX.md` first for active threads, project decisions, and reusable skills.",
    "Only open files under `.zergr/context/threads/` or `.zergr/context/skills/` when relevant to the current task.",
    END_MARK,
  ].join("\n");
}

export async function ensureGitExclude(root, on) {
  const gitDir = await exec("git", ["rev-parse", "--git-dir"], { cwd: root, on, timeout: 6000 }).catch(() => null);
  if (!gitDir || gitDir.code !== 0) return false;
  const raw = gitDir.stdout.trim();
  const dir = raw.startsWith("/") ? raw : `${root}/${raw}`;
  const excludePath = `${dir}/info/exclude`;
  const existing = (await readTextFile(excludePath, { on }).catch(() => null)) ?? "";
  const needed = [".zergr/", ".agents/skills/zergr-*", ".claude/skills/zergr-*"];
  const missing = needed.filter(line => !existing.split("\n").some(l => l.trim() === line));
  if (!missing.length) return true;
  const next = (existing ? existing.replace(/\n*$/, "\n") : "") + "# Zergr project context (local)\n" + missing.join("\n") + "\n";
  await writeFileSh(excludePath, next, on);
  return true;
}

async function upsertPointerFile(path, on, createIfMissing) {
  const existing = await readTextFile(path, { on }).catch(() => null);
  if (existing === null && !createIfMissing) return false;
  const block = agentsPointerBlock();
  let next;
  if (!existing) {
    next = `${block}\n`;
  } else if (existing.includes(START_MARK) && existing.includes(END_MARK)) {
    const re = new RegExp(`${START_MARK}[\\s\\S]*?${END_MARK}`);
    next = existing.replace(re, block);
  } else {
    next = `${existing.replace(/\n*$/, "\n\n")}${block}\n`;
  }
  if (next === existing) return true;
  await writeFileSh(path, next, on);
  return true;
}

export async function ensureWired(root, on) {
  await ensureGitExclude(root, on).catch(() => {});
  const wiredAgents = await upsertPointerFile(`${root}/AGENTS.md`, on, true);
  await upsertPointerFile(`${root}/CLAUDE.md`, on, false);
  return wiredAgents;
}

async function symlinkSkill(root, slug, on) {
  const target = `../../../${CONTEXT_REL}/skills/${slug}.md`;
  const script = `
    mkdir -p "$1/.agents/skills/zergr-$2" && ln -sfn "$3" "$1/.agents/skills/zergr-$2/SKILL.md"
    if [ -d "$1/.claude" ]; then
      mkdir -p "$1/.claude/skills/zergr-$2" && ln -sfn "$3" "$1/.claude/skills/zergr-$2/SKILL.md"
    fi
  `;
  await exec("sh", ["-c", script, "sh", root, slug, target], { on, timeout: 8000 }).catch(() => null);
}

async function unlinkSkill(root, slug, on) {
  const script = 'rm -rf "$1/.agents/skills/zergr-$2" "$1/.claude/skills/zergr-$2"';
  await exec("sh", ["-c", script, "sh", root, slug], { on, timeout: 8000 }).catch(() => null);
}

async function readState(root, on) {
  const raw = await readTextFile(`${root}/${CONTEXT_REL}/state.json`, { on }).catch(() => null);
  if (!raw) return { decisions: [], lastDistilled: {} };
  try {
    const parsed = JSON.parse(raw);
    return {
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
      lastDistilled: parsed.lastDistilled && typeof parsed.lastDistilled === "object" ? parsed.lastDistilled : {},
    };
  } catch {
    return { decisions: [], lastDistilled: {} };
  }
}

async function writeState(root, state, on) {
  await writeFileSh(`${root}/${CONTEXT_REL}/state.json`, JSON.stringify(state, null, 2) + "\n", on);
}

export async function readContextState(root, on) {
  const base = `${root}/${CONTEXT_REL}`;
  const [indexText, agentsText, state, threadPaths, skillPaths] = await Promise.all([
    readTextFile(`${base}/INDEX.md`, { on }).catch(() => null),
    readTextFile(`${root}/AGENTS.md`, { on }).catch(() => null),
    readState(root, on),
    listMarkdownFiles(`${base}/threads`, on),
    listMarkdownFiles(`${base}/skills`, on),
  ]);

  const readItems = async (paths, kind) => {
    const items = await Promise.all(paths.map(async p => {
      const raw = (await readTextFile(p, { on }).catch(() => null)) ?? "";
      const { meta, body } = parseFrontmatter(raw);
      const file = p.split("/").pop() ?? "";
      const slug = file.replace(/\.md$/, "");
      return {
        kind,
        slug,
        path: p,
        relPath: `${CONTEXT_REL}/${kind}/${file}`,
        title: meta.title || meta.name || slug,
        summary: meta.summary || meta.description || body.split("\n").find(l => l.trim() && !l.startsWith("#")) || "",
        updated: meta.updated || "",
        updatedAt: Number(meta.updated_at) || Date.parse(meta.updated || "") || 0,
        body,
        raw,
      };
    }));
    items.sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));
    return items;
  };

  const [threads, skills] = await Promise.all([
    readItems(threadPaths, "threads"),
    readItems(skillPaths, "skills"),
  ]);

  return {
    root,
    on,
    indexText: indexText ?? "",
    indexTokens: estimateTokens(indexText ?? ""),
    wired: Boolean(agentsText && agentsText.includes(START_MARK)),
    decisions: state.decisions,
    threads,
    skills,
  };
}

export async function rebuildIndex(root, projectName, on) {
  const base = `${root}/${CONTEXT_REL}`;
  const state = await readState(root, on);
  const current = await readContextState(root, on);
  const now = Date.now();

  const activeThreads = [];
  for (const t of current.threads) {
    if (t.updatedAt && now - t.updatedAt > ARCHIVE_AFTER_MS) {
      await moveFileSh(t.path, `${base}/archive/${t.slug}.md`, on);
    } else {
      activeThreads.push(t);
    }
  }

  const lines = [
    `# ${projectName || root.split("/").pop() || "Project"} Context`,
    `_Managed by Zergr (${isoDate(now)}). Open linked files only when relevant._`,
    "",
  ];

  if (activeThreads.length) {
    lines.push("## Active Threads");
    for (const t of activeThreads.slice(0, MAX_THREADS_IN_INDEX)) {
      const when = t.updated ? ` (${t.updated})` : "";
      lines.push(`- [\`threads/${t.slug}.md\`](threads/${t.slug}.md) — ${t.summary || t.title}${when}`);
    }
    lines.push("");
  }

  if (current.skills.length) {
    lines.push("## Project Skills");
    for (const s of current.skills) {
      lines.push(`- [\`skills/${s.slug}.md\`](skills/${s.slug}.md) — ${s.summary || s.title}`);
    }
    lines.push("");
  }

  if (state.decisions.length) {
    lines.push("## Decisions & Gotchas");
    for (const d of state.decisions.slice(0, MAX_DECISIONS)) {
      lines.push(`- ${d}`);
    }
    lines.push("");
  }

  if (!activeThreads.length && !current.skills.length && !state.decisions.length) {
    lines.push("_No distilled threads or skills yet. Finish an agent turn or click Distill now in Zergr._", "");
  }

  const indexText = lines.join("\n");
  await writeFileSh(`${base}/INDEX.md`, indexText, on);
  return indexText;
}

export async function deleteContextItem(root, kind, slug, projectName, on) {
  const path = `${root}/${CONTEXT_REL}/${kind}/${slug}.md`;
  await removeFileSh(path, on);
  if (kind === "skills") await unlinkSkill(root, slug, on);
  await rebuildIndex(root, projectName, on);
}

export async function sendHandoffToPane(address, relPath, summary) {
  if (!address) return false;
  const line = `Read \`${relPath}\` for context (${summary || "project handoff"}).`;
  const r = await hc(["send", address, line]).catch(() => null);
  return r?.code === 0;
}

function extractJson(raw) {
  const text = String(raw ?? "").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
}

function buildDistillPrompt({ projectName, indexText, gitStatus, gitDiffStat, transcript, forceSkill }) {
  return [
    "You are Zergr's fast project-context distiller. Output ONLY valid JSON (no markdown fences, no commentary).",
    `Project: ${projectName}`,
    forceSkill
      ? "The user explicitly asked to HARVEST A REUSABLE SKILL from this terminal session. Always populate `skill`."
      : "Decide if this agent turn produced meaningful progress, a decision, a bug fix, or a reusable workflow.",
    "",
    "Return JSON matching this exact schema:",
    "{",
    '  "worthy": boolean,',
    '  "thread_slug": "short-kebab-slug",',
    '  "thread_title": "Short title",',
    '  "thread_summary": "One crisp sentence (<120 chars) for INDEX.md",',
    '  "thread_markdown": "Concise markdown (Goal, What changed, Files, Next steps) under 25 lines",',
    '  "decisions": ["Optional short project-wide invariant/gotcha (<110 chars)"],',
    '  "skill": null | {',
    '    "slug": "short-kebab-slug",',
    '    "name": "short-kebab-slug",',
    '    "description": "One-line trigger: Use when ...",',
    '    "markdown": "Concise reusable steps / commands / gotchas under 30 lines"',
    "  }",
    "}",
    "",
    "Rules:",
    "- Set worthy=false if the transcript is just idle chat, ls/status checks, or trivial output (unless harvesting a skill).",
    "- Keep thread_markdown tight and factual. Reuse an existing thread_slug from INDEX.md if continuing the same task.",
    "- Only emit `skill` if a genuinely reusable workflow, build/test recipe, or non-obvious gotcha was learned (or if forced).",
    "",
    "Current INDEX.md:",
    indexText || "(empty)",
    "",
    "git status --short:",
    gitStatus || "(clean / not a git repo)",
    "",
    "git diff --stat:",
    gitDiffStat || "(none)",
    "",
    "Recent terminal output:",
    transcript,
  ].join("\n");
}

async function runDistillerLlm(prompt, root, on) {
  const b64 = utf8ToBase64(prompt);
  // 1. Try Claude Haiku (fastest & cheapest)
  const claudeCmd = 'command -v claude >/dev/null 2>&1 || exit 127; printf "%s" "$1" | (base64 -d 2>/dev/null || base64 -D) | claude --model haiku -p --output-format text';
  const claudeRes = await exec("sh", ["-c", claudeCmd, "sh", b64], { cwd: root, on, timeout: 60000 }).catch(() => null);
  if (claudeRes?.code === 0) {
    const parsed = extractJson(claudeRes.stdout);
    if (parsed) return { parsed, via: "claude-haiku" };
  }
  // 2. Fallback to Codex CLI
  const codexCmd = 'command -v codex >/dev/null 2>&1 || exit 127; printf "%s" "$1" | (base64 -d 2>/dev/null || base64 -D) | codex exec -';
  const codexRes = await exec("sh", ["-c", codexCmd, "sh", b64], { cwd: root, on, timeout: 60000 }).catch(() => null);
  if (codexRes?.code === 0) {
    const parsed = extractJson(codexRes.stdout);
    if (parsed) return { parsed, via: "codex" };
  }
  return null;
}

function heuristicDistill({ projectName, gitStatus, transcript, forceSkill }) {
  const changedFiles = (gitStatus || "").split("\n").map(l => l.trim()).filter(Boolean).slice(0, 8);
  const lines = transcript.split("\n").map(l => l.trim()).filter(l => l.length > 8).slice(-14);
  if (!changedFiles.length && lines.length < 3 && !forceSkill) return { worthy: false };
  const slug = slugify(`${projectName}-${isoDate()}`, "session-notes");
  return {
    worthy: true,
    thread_slug: slug,
    thread_title: `${projectName} session notes`,
    thread_summary: changedFiles.length
      ? `Updated ${changedFiles.length} file(s): ${changedFiles.slice(0, 3).map(f => f.replace(/^\S+\s+/, "")).join(", ")}`
      : lines[lines.length - 1].slice(0, 100),
    thread_markdown: [
      "## Snapshot",
      changedFiles.length ? "### Changed files\n" + changedFiles.map(f => `- \`${f}\``).join("\n") : "",
      lines.length ? "### Recent output\n```\n" + lines.join("\n") + "\n```" : "",
    ].filter(Boolean).join("\n\n"),
    decisions: [],
    skill: forceSkill ? {
      slug: slugify(`${projectName}-workflow`, "workflow"),
      name: slugify(`${projectName}-workflow`, "workflow"),
      description: `Use when repeating this ${projectName} workflow.`,
      markdown: "## Captured steps\n```\n" + lines.join("\n") + "\n```",
    } : null,
  };
}

export async function distillTurn({ space, address, manual = false, forceSkill = false }) {
  const resolved = await resolveProjectRoot(space);
  if (!resolved?.root) return { ok: false, reason: "No project folder found" };
  const { root, on } = resolved;
  const projectName = space?.name || root.split("/").pop() || "Project";

  if (inFlight.has(root)) return { ok: false, reason: "Already distilling this project" };
  if (!manual && !forceSkill) {
    const last = lastAutoAt.get(root) ?? 0;
    if (Date.now() - last < AUTO_COOLDOWN_MS) return { ok: false, reason: "Cooldown" };
    lastAutoAt.set(root, Date.now());
  }

  inFlight.add(root);
  try {
    let rawTerm = "";
    if (address) {
      const readRes = await hc(["read", address]).catch(() => null);
      if (readRes?.code === 0) rawTerm = stripAnsi(readRes.stdout);
    }
    const termLines = rawTerm.split("\n").map(l => l.replace(/\s+$/, "")).filter(Boolean);
    const transcript = termLines.slice(-140).join("\n").slice(-8000);

    const [gitStatusRes, gitDiffRes, existingIndex, state] = await Promise.all([
      exec("git", ["status", "--short"], { cwd: root, on, timeout: 6000 }).catch(() => null),
      exec("git", ["diff", "--stat"], { cwd: root, on, timeout: 6000 }).catch(() => null),
      readTextFile(`${root}/${CONTEXT_REL}/INDEX.md`, { on }).catch(() => ""),
      readState(root, on),
    ]);
    const gitStatus = gitStatusRes?.code === 0 ? gitStatusRes.stdout.trim() : "";
    const gitDiffStat = gitDiffRes?.code === 0 ? gitDiffRes.stdout.trim() : "";

    if (!transcript && !gitStatus && !manual && !forceSkill) {
      return { ok: false, reason: "Nothing to distill" };
    }

    const prompt = buildDistillPrompt({ projectName, indexText: existingIndex, gitStatus, gitDiffStat, transcript, forceSkill });
    const llm = await runDistillerLlm(prompt, root, on);
    const result = llm?.parsed ?? heuristicDistill({ projectName, gitStatus, transcript, forceSkill });

    if (!result || (!result.worthy && !forceSkill && !manual)) {
      return { ok: true, skipped: true };
    }

    const now = Date.now();
    const today = isoDate(now);

    if (result.thread_markdown || result.thread_summary) {
      const slug = slugify(result.thread_slug || result.thread_title, "thread");
      const content = formatFrontmatter({
        title: result.thread_title || slug,
        summary: result.thread_summary || "",
        updated: today,
        updated_at: String(now),
      }, result.thread_markdown || result.thread_summary || "");
      await writeFileSh(`${root}/${CONTEXT_REL}/threads/${slug}.md`, content, on);
    }

    let skillSlug = null;
    if (result.skill && (result.skill.markdown || result.skill.description)) {
      skillSlug = slugify(result.skill.slug || result.skill.name, "skill");
      const skillDoc = formatFrontmatter({
        name: skillSlug,
        description: result.skill.description || `Project skill for ${projectName}`,
        updated: today,
        updated_at: String(now),
      }, result.skill.markdown || "");
      await writeFileSh(`${root}/${CONTEXT_REL}/skills/${skillSlug}.md`, skillDoc, on);
      await symlinkSkill(root, skillSlug, on);
    }

    if (Array.isArray(result.decisions) && result.decisions.length) {
      const seen = new Set(state.decisions.map(d => d.toLowerCase()));
      for (const d of result.decisions) {
        const clean = String(d ?? "").trim();
        if (clean && !seen.has(clean.toLowerCase())) {
          state.decisions.unshift(clean);
          seen.add(clean.toLowerCase());
        }
      }
      state.decisions = state.decisions.slice(0, MAX_DECISIONS);
    }
    if (address) state.lastDistilled[address] = { at: now };
    await writeState(root, state, on);

    await rebuildIndex(root, projectName, on);
    await ensureWired(root, on);

    return { ok: true, via: llm?.via ?? "local", skillSlug };
  } catch (err) {
    if (manual || forceSkill) {
      notify({ title: "Context distill failed", body: String(err?.message || err), level: "error", timeout: 5000 });
    }
    return { ok: false, reason: String(err?.message || err) };
  } finally {
    inFlight.delete(root);
  }
}

export function isAutoDistillEnabled() {
  const v = shared("context.auto_distill");
  return v === undefined ? true : Boolean(v);
}

export function isDistilling(root) {
  return inFlight.has(root);
}
