// opencode-obsidian-export — OpenCode V2 plugin
//
// Auto-saves sessions to an Obsidian vault when a turn finishes, plus a
// manual `export_to_obsidian` tool (used by the /export2obsidian-summary and
// /export2obsidian-transcript commands).
//
// One note per ROOT session: every descendant (subagent child, OpenChamber
// operator child, workflow agent) is a nested block inside the root's note,
// delimited by
//   <!-- session:<id> begin kind=<root|subagent|operator-child|workflow-agent> -->
//   <!-- session:<id> end -->
// A finished turn rewrites only that session's block. Parents come from
// Session.parentID or metadata.openchamber.parentID (ctx.session.get returns
// both: https://opencode.ai/docs/api, schema Session.Info). Summary-only
// exports (transcript:false) stay standalone per-session notes.
//
// V2 plugin shape (https://opencode.ai/docs/build/plugins/server): default
// export `{ id, setup(ctx) }`; setup returns the cleanup function.
//   - Tool: `ctx.tool.transform((editor) => editor.add({ name, description,
//     input (JSON Schema), options, execute(input, context) }))`; execute
//     returns `{ content: string }` and `context.sessionID` is the caller.
//   - Auto export: `ctx.event.subscribe({ types, signal })`; a finished turn
//     is `session.execution.succeeded` with the id at `event.data.sessionID`
//     (V2 has no `session.idle`).
//   - Reads: `ctx.session.get({ sessionID })` and `ctx.session.context(
//     { sessionID })` (flat messages; only those after the last compaction).
//
// Configuration: see the README ("Configuration"). In short, every setting
// resolves independently through four layers, highest first:
//   1. entry options  (the "options" of this plugin's entry in opencode.json)
//   2. local file     (~/.config/opencode/obsidian-export.json, or the path in
//                      OBSIDIAN_EXPORT_CONFIG)
//   3. environment    (OBSIDIAN_VAULT_PATH, OPENCODE_LOG_SUBDIR, ...)
//   4. built-in defaults

import { writeFile, appendFile, readFile, mkdir, unlink, rename, stat, access, readdir, open } from "node:fs/promises";
import { readFileSync, statSync, constants as fsConstants } from "node:fs";
import path from "node:path";
import os from "node:os";

const PKG_NAME = "opencode-obsidian-export";
const PKG_VERSION = "2.7.0";

// ─── Configuration ──────────────────────────────────────────────────────
// Keys: vaultPath, logSubdir, userName, assistantName, sessionPrefix,
// filenameFormat, projectFolders. Each key's environment variable is below.
// The local file exists because a loose plugin file gets no entry options and
// a service started by launchd or OpenChamber does not inherit the shell's
// environment. It is re-read whenever its mtime or size changes (checked on
// every export, no file watcher); entry options and env are read as they are.
//
// A value that is the wrong type or fails validation is ignored with one log
// line; that key then falls through to the next layer and finally the default.
// A local file that is not valid JSON is ignored as a whole. Nothing throws.

const DEFAULTS = Object.freeze({
  logSubdir: "OpenCode-Logs",
  userName: "You",
  assistantName: "Assistant",
  sessionPrefix: "Session",
  filenameFormat: "{date} - {title}",
  projectFolders: true,
});

const CONFIG_KEYS = Object.freeze({
  vaultPath: "OBSIDIAN_VAULT_PATH",
  logSubdir: "OPENCODE_LOG_SUBDIR",
  userName: "OPENCODE_USER_NAME",
  assistantName: "OPENCODE_ASSISTANT_NAME",
  sessionPrefix: "OPENCODE_SESSION_PREFIX",
  filenameFormat: "OPENCODE_FILENAME_FORMAT",
  projectFolders: "OPENCODE_PROJECT_FOLDERS",
});

const FILENAME_TOKENS = ["date", "hostname", "title", "sessionId"];
const LABEL_MAX = 100;

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function redactHome(p) {
  const home = os.homedir();
  if (typeof p !== "string" || !home) return p;
  if (p === home) return "~";
  return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// → { unset: true } | { value } | { error: "reason" }. null/undefined/blank
// mean "not set in this layer"; anything else is validated.
function normalizeValue(key, raw) {
  if (raw === undefined || raw === null) return { unset: true };

  if (key === "projectFolders") {
    if (typeof raw === "boolean") return { value: raw };
    if (typeof raw === "string") {
      const s = raw.trim().toLowerCase();
      if (!s) return { unset: true };
      if (/^(1|true|yes|on)$/.test(s)) return { value: true };
      if (/^(0|false|no|off)$/.test(s)) return { value: false };
    }
    return { error: "expected true or false" };
  }

  if (typeof raw !== "string") return { error: "expected a string" };
  const s = raw.trim();
  if (!s) return { unset: true };

  switch (key) {
    case "vaultPath": {
      const expanded = expandHome(s);
      if (s.startsWith("~") && expanded === s) return { error: 'only "~" and "~/..." are supported; use an absolute path' };
      if (!path.isAbsolute(expanded)) return { error: "must be an absolute path or start with ~/" };
      return { value: path.resolve(expanded) };
    }
    case "logSubdir": {
      if (s.includes("\\")) return { error: 'use "/" as the separator' };
      if (path.posix.isAbsolute(s) || /^[A-Za-z]:/.test(s)) return { error: "must be relative to the vault" };
      if (s.split("/").includes("..")) return { error: 'must not contain ".."' };
      return { value: path.posix.normalize(s).replace(/\/+$/, "") || "." };
    }
    case "filenameFormat": {
      if (/[\\/]/.test(s)) return { error: "must not contain path separators" };
      const unknown = [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((t) => !FILENAME_TOKENS.includes(t));
      if (unknown.length) {
        return { error: `unknown token ${unknown.map((t) => `{${t}}`).join(", ")} (allowed: ${FILENAME_TOKENS.map((t) => `{${t}}`).join(" ")})` };
      }
      return { value: s };
    }
    default: {
      // userName, assistantName, sessionPrefix: free text on one line
      const one = s.replace(/\s+/g, " ");
      if (one.length > LABEL_MAX) return { error: `longer than ${LABEL_MAX} characters` };
      return { value: one };
    }
  }
}

// Pure. layers: [{ id: "options"|"file"|"env", label, data, envNames? }], highest
// priority first. → { values, sources, problems }.
function resolveConfig(layers) {
  const problems = [];
  const picked = layers.map((layer) => {
    const out = {};
    const data = layer.data;
    if (data === undefined || data === null) return out;
    if (!isPlainObject(data)) {
      problems.push(`${layer.label}: expected an object, ignored`);
      return out;
    }
    const unknown = [];
    for (const [key, raw] of Object.entries(data)) {
      if (!(key in CONFIG_KEYS)) {
        unknown.push(key);
        continue;
      }
      const r = normalizeValue(key, raw);
      if (r.error) problems.push(`${layer.label} ${layer.envNames ? CONFIG_KEYS[key] : key}: ${r.error}`);
      else if (!r.unset) out[key] = r.value;
    }
    if (unknown.length) problems.push(`${layer.label}: unknown key(s) ignored: ${unknown.join(", ")}`);
    return out;
  });

  const values = {};
  const sources = {};
  for (const key of Object.keys(CONFIG_KEYS)) {
    const i = picked.findIndex((p) => key in p);
    if (i >= 0) {
      values[key] = picked[i][key];
      sources[key] = layers[i].id;
    } else {
      values[key] = DEFAULTS[key];
      sources[key] = "default";
    }
  }
  return { values, sources, problems };
}

// Entry options of the running instance(s); set by setup(), cleared by its cleanup.
let ENTRY_OPTIONS;

function setPluginOptions(options) {
  ENTRY_OPTIONS = options;
}

// Where the local file is looked for, in order: OBSIDIAN_EXPORT_CONFIG (an
// exact file, always wins), then the first of these that exists:
//   ~/.config/opencode/obsidian-export.json
//   $OPENCODE_CONFIG_DIR/obsidian-export.json
//   $XDG_CONFIG_HOME/opencode/obsidian-export.json
// When none exists the first one is the (absent) path, so a machine that uses
// the default location behaves exactly as before. The extra directories exist
// for a server whose home is not where its config lives (a container whose
// config dir is set through the environment).
function configFileCandidates() {
  const list = [path.join(os.homedir(), ".config", "opencode", "obsidian-export.json")];
  const dir = process.env.OPENCODE_CONFIG_DIR;
  if (typeof dir === "string" && dir.trim()) list.push(path.join(path.resolve(expandHome(dir.trim())), "obsidian-export.json"));
  const xdg = process.env.XDG_CONFIG_HOME;
  if (typeof xdg === "string" && xdg.trim() && path.isAbsolute(xdg.trim())) {
    list.push(path.join(xdg.trim(), "opencode", "obsidian-export.json"));
  }
  return [...new Set(list)];
}

function configFilePath() {
  const fromEnv = process.env.OBSIDIAN_EXPORT_CONFIG;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return { file: path.resolve(expandHome(fromEnv.trim())), explicit: true };
  }
  const candidates = configFileCandidates();
  for (const file of candidates) {
    try {
      if (statSync(file).isFile()) return { file, explicit: false };
    } catch {
      // not here
    }
  }
  return { file: candidates[0], explicit: false };
}

// Parsed local file, cached by (path, mtime, size, inode): an edit is picked up
// on the next call, an unchanged file is not re-read.
let FILE_CACHE = { key: null, data: undefined, status: "absent", problem: null };

function readConfigFile() {
  const { file, explicit } = configFilePath();
  let st = null;
  try {
    st = statSync(file);
  } catch {
    // absent or unreadable
  }
  const key = st ? `${file}|${st.mtimeMs}|${st.size}|${st.ino}` : `${file}|absent`;
  if (FILE_CACHE.key === key) return { file, ...FILE_CACHE };

  let data;
  let status = "ok";
  let problem = null;
  const shown = redactHome(file);
  if (!st) {
    status = "absent";
    if (explicit) problem = `OBSIDIAN_EXPORT_CONFIG points to ${shown}, which does not exist or cannot be read`;
  } else if (!st.isFile()) {
    status = "invalid";
    problem = `local config ${shown} is not a regular file; ignored`;
  } else {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (isPlainObject(parsed)) data = parsed;
      else {
        status = "invalid";
        problem = `local config ${shown} must contain a JSON object; ignored`;
      }
    } catch (err) {
      status = "invalid";
      problem = `local config ${shown} is not valid JSON (${String(err?.message || err).slice(0, 120)}); ignored as a whole`;
    }
  }
  FILE_CACHE = { key, data, status, problem };
  return { file, ...FILE_CACHE };
}

const FALLBACK_CONFIG = () => ({
  vaultPath: undefined,
  ...DEFAULTS,
  sources: Object.fromEntries(Object.keys(CONFIG_KEYS).map((k) => [k, "default"])),
  problems: [],
  configFile: { path: "", status: "absent" },
});

// Human text for "where can the local file live": the explicit path, or every
// candidate location (home shown as ~).
function configWhere() {
  const { file, explicit } = configFilePath();
  if (explicit) return redactHome(file);
  return configFileCandidates().map(redactHome).join(" or ");
}

// Resolved configuration. Cheap (one stat) and called per export, so a changed
// local file takes effect without a restart. Never throws. `quiet` skips the
// "problem" / "reloaded" log notes (used by the logger itself).
function getConfig({ quiet = false } = {}) {
  try {
    const f = readConfigFile();
    const env = {};
    for (const [key, name] of Object.entries(CONFIG_KEYS)) env[key] = process.env[name];
    const r = resolveConfig([
      { id: "options", label: "entry options", data: ENTRY_OPTIONS },
      { id: "file", label: "local config", data: f.data },
      { id: "env", label: "env", data: env, envNames: true },
    ]);
    const problems = f.problem ? [f.problem, ...r.problems] : r.problems;
    const cfg = { ...r.values, sources: r.sources, problems, configFile: { path: f.file, status: f.status } };
    if (!quiet) noteConfig(cfg);
    return cfg;
  } catch (err) {
    return FALLBACK_CONFIG();
  }
}

// One redacted line: where the vault is, how notes are named, and which layer
// each value came from. Names and prefixes are left out on purpose.
function configSummary(cfg) {
  const src = (k) => cfg.sources[k];
  const vault = cfg.vaultPath ? `${redactHome(cfg.vaultPath)} (${src("vaultPath")})` : "<unset>";
  return (
    `vaultPath=${vault}, logSubdir=${cfg.logSubdir} (${src("logSubdir")}), ` +
    `filenameFormat="${cfg.filenameFormat}" (${src("filenameFormat")}), ` +
    `projectFolders=${cfg.projectFolders} (${src("projectFolders")}), ` +
    `configFile=${redactHome(cfg.configFile.path)} [${cfg.configFile.status}]`
  );
}

// Log a changed configuration (after the first time it was seen) and any new
// problems, once each.
const CONFIG_NOTES = { summary: undefined, problems: undefined };

function noteConfig(cfg) {
  const summary = configSummary(cfg);
  const prev = CONFIG_NOTES.summary;
  CONFIG_NOTES.summary = summary;
  if (prev !== undefined && prev !== summary) void logToFile(`config reloaded: ${summary}`);

  const sig = JSON.stringify(cfg.problems);
  if (sig !== CONFIG_NOTES.problems) {
    CONFIG_NOTES.problems = sig;
    if (cfg.problems.length) {
      void logError(
        `config:${sig}`,
        `config: ${cfg.problems.length} problem(s); each affected setting uses the next layer or its default. ${cfg.problems.join("; ")}`
      );
    }
  }
}

function resolveLogDir(vaultPath, logSubdir) {
  return path.join(expandHome(vaultPath), logSubdir);
}

// null when the vault is usable (an existing, writable directory), else a short
// reason. The vault is never created: a mistyped path must not leave a stray
// folder behind.
async function vaultProblem(vaultPath) {
  try {
    const st = await stat(vaultPath);
    if (!st.isDirectory()) return "is not a directory";
    await access(vaultPath, fsConstants.W_OK);
    return null;
  } catch (err) {
    if (err?.code === "ENOENT") return "does not exist";
    if (err?.code === "EACCES" || err?.code === "EPERM") return "is not writable";
    return `is not usable (${err?.code || err?.message || err})`;
  }
}

class VaultError extends Error {}

async function assertVaultUsable(cfg) {
  const why = await vaultProblem(cfg.vaultPath);
  if (why) throw new VaultError(`vault ${redactHome(cfg.vaultPath)} ${why}`);
}

// ─── Silent logging (to file, never stdout/stderr) ──────────────────────
// Plugin output on stderr shows up in the TUI as red text. Keep it in files:
//   <vault>/<logSubdir>/.plugin.log    normal log, when the vault is usable
//   <config dir>/obsidian-export.log   fallback, next to the local config file
//                                      (~/.config/opencode by default). Errors are
//                                      always written here too; normal lines only
//                                      when the vault log cannot be written.
// Writes are serialized, so lines keep their order. Logging never throws.

const FALLBACK_LOG_MAX = 256 * 1024;
const ERROR_REPEAT_MS = 10 * 60 * 1000;
const ERROR_SEEN = new Map();
let LOG_CHAIN = Promise.resolve();

function fallbackLogPath() {
  return path.join(path.dirname(configFilePath().file), "obsidian-export.log");
}

async function appendFallback(line) {
  const file = fallbackLogPath();
  await mkdir(path.dirname(file), { recursive: true });
  try {
    if ((await stat(file)).size > FALLBACK_LOG_MAX) await rename(file, `${file}.1`);
  } catch {
    // no file yet
  }
  await appendFile(file, line);
}

// `cfg` is the configuration at the time the line was logged, so a line about
// one vault is never written into another vault's log after a config change.
// Every line carries the host name: the vault's .plugin.log can be shared by
// several machines (a synced vault), and the lines must say whose they are.
const logHost = () => {
  try {
    return os.hostname().split(".")[0] || "unknown-host";
  } catch {
    return "unknown-host";
  }
};

async function writeLogLine(message, alsoFallback, cfg) {
  const line = `[${new Date().toISOString()}] [${logHost()}] ${message}\n`;
  let wrotePrimary = false;
  try {
    if (cfg?.vaultPath && (await vaultProblem(cfg.vaultPath)) === null) {
      const dir = resolveLogDir(cfg.vaultPath, cfg.logSubdir);
      await mkdir(dir, { recursive: true });
      await appendFile(path.join(dir, ".plugin.log"), line);
      wrotePrimary = true;
    }
  } catch {
    // fall through to the fallback log
  }
  if (wrotePrimary && !alsoFallback) return;
  try {
    await appendFallback(line);
  } catch {
    // logging must never break the plugin
  }
}

function enqueueLog(message, alsoFallback) {
  const cfg = getConfig({ quiet: true });
  LOG_CHAIN = LOG_CHAIN.then(() => writeLogLine(message, alsoFallback, cfg)).catch(() => {});
  return LOG_CHAIN;
}

function logToFile(message) {
  return enqueueLog(String(message), false);
}

// Errors: visible even when the vault is missing. The same `key` is logged at
// most once per ERROR_REPEAT_MS so a broken setup does not fill the log.
function logError(key, message) {
  const now = Date.now();
  const last = ERROR_SEEN.get(key);
  if (last !== undefined && now - last < ERROR_REPEAT_MS) return Promise.resolve();
  if (ERROR_SEEN.size >= 200) ERROR_SEEN.clear();
  ERROR_SEEN.set(key, now);
  return enqueueLog(`ERROR ${message}`, true);
}

const errText = (err) => String(err?.stack || err?.message || err).split("\n").slice(0, 6).join(" | ");

function currentLogDir() {
  const cfg = getConfig({ quiet: true });
  return cfg.vaultPath ? resolveLogDir(cfg.vaultPath, cfg.logSubdir) : null;
}

// ─── v2 shape normalisers ───────────────────────────────────────────────
// v1 messages looked like { info: { role }, parts: [...] } with tool parts
// keyed on `.tool`. v2 messages are flat: { type, content: [...] } with tool
// parts keyed on `.name`, and plain-text messages carrying `.text` directly.
// These readers accept either shape so the plugin survives further churn.

function msgRole(msg) {
  return msg?.type || msg?.info?.role || "unknown";
}

function msgParts(msg) {
  if (Array.isArray(msg?.content)) return msg.content;
  if (Array.isArray(msg?.parts)) return msg.parts;
  if (typeof msg?.text === "string" && msg.text) return [{ type: "text", text: msg.text }];
  return [];
}

function partToolName(part) {
  return part?.name || part?.tool || "";
}

function sessionDirectory(info) {
  return info?.location?.directory || info?.directory || "";
}

// ─── Project folder ─────────────────────────────────────────────────────
// A session's project = the git repo its directory belongs to. A linked
// worktree (".git" is a file pointing into <repo>/.git/worktrees/) maps to its
// main repo, so every checkout of one repo lands in the same folder. Without
// git: the directory's own name. The home folder is never treated as a repo.

const UNSORTED = "_unsorted";

function folderName(name) {
  const clean = sanitizeTitle(String(name || "")).replace(/^[.\s_-]+/, "").trim();
  return clean || UNSORTED;
}

async function projectNameFor(directory) {
  if (!directory || typeof directory !== "string") return UNSORTED;
  const home = os.homedir();
  let cur = path.resolve(directory);
  for (let i = 0; i < 12 && cur && cur !== home && cur !== path.dirname(cur); i++) {
    let st = null;
    try {
      st = await stat(path.join(cur, ".git"));
    } catch {
      // not a repo root here
    }
    if (st?.isDirectory()) return folderName(path.basename(cur));
    if (st?.isFile()) {
      const text = await readFile(path.join(cur, ".git"), "utf-8").catch(() => "");
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      const wt = m && /^(.*?)[\\/]\.git[\\/]worktrees[\\/]/.exec(m[1]);
      return folderName(path.basename(wt ? wt[1] : cur));
    }
    cur = path.dirname(cur);
  }
  return folderName(path.basename(path.resolve(directory)));
}

// Only real conversation goes into the note. v2 also emits system, synthetic,
// idle and agent-switched messages, which are machinery rather than dialogue.
const TRANSCRIPT_ROLES = new Set(["user", "assistant"]);

// ─── Helpers ────────────────────────────────────────────────────────────

function sanitizeTitle(title) {
  return String(title)
    .replace(/[\\/:*?"<>|]/g, "")
    .trim()
    .slice(0, 60);
}

// Tokens: {date} {hostname} {title} {sessionId}. Always ends in ".md".
function buildFilename(format, tokens) {
  let name = format.replace(
    /\{(date|hostname|title|sessionId)\}/g,
    (_, k) => tokens[k] ?? ""
  );
  // A name never carries a path: separators (from a format or a tool-supplied
  // filename) become "-", so a note cannot land outside its folder.
  name = name.replace(/[\\/]+/g, "-");
  name = name.replace(/\s{2,}/g, " ").replace(/^[\s-]+|[\s-]+$/g, "").trim();
  if (!name) name = tokens.title || tokens.sessionId || "session";
  if (!name.toLowerCase().endsWith(".md")) name += ".md";
  return name;
}

function extractText(parts) {
  return parts
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n\n")
    .trim();
}

function extractToolNotes(parts) {
  return parts
    .filter((p) => p.type === "tool")
    .map((p) => {
      const input = p.state?.input ? JSON.stringify(p.state.input) : "";
      return `> 🔧 tool: \`${partToolName(p)}\` ${input}`;
    });
}

// ─── Agent-context extraction ───────────────────────────────────────────
// Beyond the raw transcript, distill a compact summary so a FUTURE agent can
// @-load this note and resume without re-deriving everything.

const YAML_ESCAPE = (s) =>
  typeof s === "string" && /[:#\-?\[\]{}&*!|>'"%@`\n]/.test(s)
    ? JSON.stringify(s)
    : s;

const FILE_ARG_KEYS = ["filePath", "path", "file"];

function extractFilesTouched(messages) {
  const files = new Set();
  for (const msg of messages) {
    for (const p of msgParts(msg)) {
      if (p.type !== "tool") continue;
      const input = p.state?.input || {};
      for (const k of FILE_ARG_KEYS) {
        if (typeof input[k] === "string") files.add(input[k]);
      }
    }
  }
  return [...files];
}

function extractToolUsage(messages) {
  const counts = new Map();
  for (const msg of messages) {
    for (const p of msgParts(msg)) {
      if (p.type !== "tool") continue;
      const name = partToolName(p);
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

// Line-based heuristics: cheap, deterministic, no extra LLM call.
const HIGHLIGHT_PATTERNS = [
  { tag: "decision", re: /\b(decided|chose|going with|we will|approach:|plan:)\b/i },
  { tag: "gotcha", re: /\b(gotcha|caveat|note that|be careful|important:|warning|caution|beware)\b/i },
  { tag: "todo", re: /\b(todo|follow-?up|next step|remaining|still need|not yet)\b/i },
  { tag: "fix", re: /\b(root cause|the bug|the issue was|fixed by|because)\b/i },
];

function extractHighlights(messages, max = 12) {
  const out = [];
  for (const msg of messages) {
    if (msgRole(msg) !== "assistant") continue;
    for (const p of msgParts(msg)) {
      if (p.type !== "text" || !p.text) continue;
      for (const raw of p.text.split(/\n+/)) {
        const line = raw.trim().replace(/^[-*>#\s]+/, "");
        if (line.length < 12 || line.length > 240) continue;
        for (const { tag, re } of HIGHLIGHT_PATTERNS) {
          if (re.test(line)) {
            out.push({ tag, line });
            break;
          }
        }
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

// First substantive user message = the session's goal.
function extractGoal(messages) {
  for (const msg of messages) {
    if (msgRole(msg) !== "user") continue;
    const text = extractText(msgParts(msg));
    if (text) return text.slice(0, 400);
  }
  return "";
}

function formatModel(model) {
  if (!model) return "";
  if (typeof model === "string") return model;
  const provider = model.providerID ? `${model.providerID}/` : "";
  return `${provider}${model.id || ""}`;
}

function formatTokens(tokens) {
  if (!tokens) return "";
  const cache = tokens.cache || {};
  const parts = [
    typeof tokens.input === "number" ? `in ${tokens.input}` : null,
    typeof tokens.output === "number" ? `out ${tokens.output}` : null,
    typeof tokens.reasoning === "number" && tokens.reasoning ? `reasoning ${tokens.reasoning}` : null,
    typeof cache.read === "number" && cache.read ? `cache-read ${cache.read}` : null,
    typeof cache.write === "number" && cache.write ? `cache-write ${cache.write}` : null,
  ].filter(Boolean);
  return parts.join(", ");
}

// ─── Heading helpers ────────────────────────────────────────────────────

const hashes = (n) => "#".repeat(Math.min(6, Math.max(1, n)));

// Push markdown headings down by `by` levels (capped at h6), leaving fenced
// code alone. Used so a nested session's own headings stay below its title.
function demoteHeadings(text, by) {
  if (!by || !text) return text;
  let fence = null;
  return text
    .split("\n")
    .map((line) => {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (!fence) fence = f[1][0];
        else if (f[1][0] === fence) fence = null;
        return line;
      }
      if (fence) return line;
      const m = /^(#{1,6})(\s.*)$/.exec(line);
      return m ? hashes(m[1].length + by) + m[2] : line;
    })
    .join("\n");
}

function buildFrontMatterLines(info, project) {
  return [
    "---",
    `session_id: ${YAML_ESCAPE(info.id || "unknown")}`,
    `title: ${YAML_ESCAPE(info.title || "")}`,
    ...(project ? [`project: ${YAML_ESCAPE(project)}`] : []),
    `created: ${new Date(info.time?.created || Date.now()).toISOString()}`,
    `updated: ${new Date(info.time?.updated || Date.now()).toISOString()}`,
    `agent: ${YAML_ESCAPE(info.agent || "")}`,
    `model: ${YAML_ESCAPE(formatModel(info.model))}`,
    `directory: ${YAML_ESCAPE(sessionDirectory(info))}`,
    `resume_cmd: ${YAML_ESCAPE(`opencode --session ${info.id || ""}`)}`,
    `exported_by: ${YAML_ESCAPE(`${PKG_NAME} ${PKG_VERSION}`)}`,
    "tags: [opencode-session, agent-context]",
    "---",
  ];
}

// `base` shifts every heading down (0 for the root session, depth+1 for a
// nested one) so the note's heading hierarchy mirrors the session tree.
function buildContextSection(info, messages, cfg, opts = {}, base = 0) {
  const goal = extractGoal(messages);
  const files = extractFilesTouched(messages);
  const tools = extractToolUsage(messages);
  const highlights = extractHighlights(messages);
  const diff = info.summary || {};
  const summary = typeof opts.summary === "string" ? opts.summary.trim() : "";
  // Summary text sits under the h3-level "Summary" heading, so push its own
  // headings below that (root keeps them as written, as before).
  const textShift = base ? base + 3 : 0;

  const ctx = [`${hashes(2 + base)} 🧭 Agent Context`, ""];
  if (goal) ctx.push(`**Goal:** ${goal.replace(/\n/g, " ")}`, "");

  // Agent-written narrative summary, passed in via the export_to_obsidian
  // tool. Placed first so a future agent reads it before anything else.
  // Absent on automatic (finished-turn) exports.
  if (summary) ctx.push(`${hashes(3 + base)} 📝 Summary`, "", demoteHeadings(summary, textShift), "");

  if (highlights.length) {
    ctx.push("**Highlights:**");
    for (const h of highlights) ctx.push(`- \`${h.tag}\` — ${h.line}`);
    ctx.push("");
  }

  if (files.length) {
    ctx.push("**Files touched:**");
    for (const f of files.slice(0, 30)) ctx.push(`- \`${f}\``);
    if (files.length > 30) ctx.push(`- …and ${files.length - 30} more`);
    ctx.push("");
  }

  if (tools.length) {
    ctx.push("**Tools used:** " + tools.map(([t, n]) => `${t}×${n}`).join(", "), "");
  }

  if (typeof diff.additions === "number") {
    ctx.push(
      `**Diff stat:** +${diff.additions} / -${diff.deletions} across ${diff.files} file(s)`,
      ""
    );
  }

  const tokenLine = formatTokens(info.tokens);
  if (tokenLine) ctx.push(`**Tokens:** ${tokenLine}`, "");
  if (typeof info.cost === "number" && info.cost > 0) {
    ctx.push(`**Cost:** $${info.cost.toFixed(4)}`, "");
  }

  ctx.push("---", "");
  return ctx.join("\n");
}

function buildAgentContext(info, messages, cfg, opts = {}) {
  return [...buildFrontMatterLines(info), ""].join("\n") + buildContextSection(info, messages, cfg, opts, 0);
}

// Who is speaking. In the root session a "user" turn is the person. In a
// child session it is the parent agent's prompt, so it says so. Assistant
// turns carry their own agent and model (v2 stores both on each message); the
// model is shown on the first turn and whenever it changes.
function speakerLabel(msg, role, cfg, from, state) {
  if (role === "user") {
    if (!from) return `🧑 ${cfg.userName}`;
    const title = String(from.title || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const who = [from.agent, title && `“${title}”`].filter(Boolean).join(" ");
    return `📨 Prompt from ${who || "parent session"}`;
  }
  const agent = msg?.agent || state.fallbackAgent || cfg.assistantName;
  const model = formatModel(msg?.model);
  const showModel = model && model !== state.lastModel;
  if (model) state.lastModel = model;
  return `🤖 ${agent}${showModel ? ` · ${model}` : ""}`;
}

// `opts.from` = { agent, title } of the parent when this is a child session.
function buildTranscriptLines(messages, cfg, base = 0, opts = {}) {
  const lines = [];
  const state = { lastModel: "", fallbackAgent: opts.agent || "" };
  // Message-text headings go below the role headings (h2 + base).
  const textShift = base ? base + 2 : 0;
  for (const msg of messages) {
    const role = msgRole(msg);
    if (!TRANSCRIPT_ROLES.has(role)) continue;

    const parts = msgParts(msg);
    const text = extractText(parts);
    const toolNotes = extractToolNotes(parts);
    if (!text && toolNotes.length === 0) continue;

    lines.push(`${hashes(2 + base)} ${speakerLabel(msg, role, cfg, opts.from, state)}`);
    if (toolNotes.length) lines.push(...toolNotes, "");
    if (text) lines.push(demoteHeadings(text, textShift));
    lines.push("");
  }
  return lines;
}

function rootHeaderLines(info, cfg) {
  const title = info.title || info.id || "Untitled Session";
  const createdMs = info.time?.created || Date.now();
  return [
    `# ${cfg.sessionPrefix}: ${title}`,
    "",
    `session_id: ${info.id || "unknown"}`,
    `created: ${new Date(createdMs).toISOString()}`,
    "",
    "---",
    "",
  ];
}

function messagesToMarkdown(info, messages, cfg, opts = {}) {
  const title = info.title || info.id || "Untitled Session";
  const sessionId = info.id || "unknown";
  const createdMs = info.time?.created || Date.now();

  const lines = [buildAgentContext(info, messages, cfg, opts)];

  // Summary-only notes stop after the Agent Context block.
  if (opts.transcript === false) {
    return { markdown: lines.join("\n"), title, sessionId, createdMs };
  }

  lines.push(...rootHeaderLines(info, cfg), ...buildTranscriptLines(messages, cfg, 0, { agent: info.agent }));

  return { markdown: lines.join("\n"), title, sessionId, createdMs };
}

// ─── Block bodies for the tree note ─────────────────────────────────────

const BLOCK_MAX_CHARS = 2_000_000;
const PROMPT_MAX_CHARS = 1500;
const KIND_ICON = {
  subagent: "🧩",
  "operator-child": "🛰️",
  "workflow-agent": "⚙️",
};

// Root block body: the same content as a standalone note, minus the front
// matter (that sits above the root block).
function renderRootOwn(info, messages, cfg, opts = {}) {
  return capBlock(
    [
      buildContextSection(info, messages, cfg, opts, 0),
      ...rootHeaderLines(info, cfg),
      ...buildTranscriptLines(messages, cfg, 0, { agent: info.agent }),
    ].join("\n")
  );
}

function childHeadingLines(info, depth, kind) {
  const title = String(info.title || info.id || "Untitled Session").replace(/\s+/g, " ").trim();
  const model = formatModel(info.model);
  const lines = [
    `${hashes(depth + 2)} ${KIND_ICON[kind] || "🧩"} ${title}`,
    "",
    `- **Agent:** ${info.agent || "unknown"}`,
  ];
  if (model) lines.push(`- **Model:** ${model}`);
  lines.push(
    `- **Session:** \`${info.id || "unknown"}\``,
    `- **Created:** ${new Date(info.time?.created || Date.now()).toISOString()}`,
    `- **Kind:** ${kind}`
  );
  return lines;
}

function truncateText(text, max = PROMPT_MAX_CHARS) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated, ${text.length - max} chars omitted]`;
}

// Cap a block body. Closes a dangling code fence so later content renders.
function capBlock(text, max = BLOCK_MAX_CHARS) {
  if (text.length <= max) return text;
  let kept = text.slice(0, max);
  const fences = (kept.match(/^\s{0,3}(```|~~~)/gm) || []).length;
  if (fences % 2 === 1) kept += "\n```";
  return `${kept}\n\n[truncated, ${text.length - max} chars omitted]`;
}

// `from` = the parent session's info, so the child's "user" turns are shown as
// the parent's prompt.
function renderChildOwn(info, messages, cfg, opts, depth, kind, from) {
  const lines = childHeadingLines(info, depth, kind);

  if (kind === "workflow-agent") {
    // Compact: prompt and final answer only, no tool dumps.
    const tokenLine = formatTokens(info.tokens);
    if (tokenLine) lines.push(`- **Tokens:** ${tokenLine}`);
    lines.push("");
    let prompt = "";
    for (const msg of messages) {
      if (msgRole(msg) !== "user") continue;
      prompt = extractText(msgParts(msg));
      if (prompt) break;
    }
    let answer = "";
    for (let i = messages.length - 1; i >= 0; i--) {
      if (msgRole(messages[i]) !== "assistant") continue;
      answer = extractText(msgParts(messages[i]));
      if (answer) break;
    }
    if (prompt) {
      lines.push("**Prompt:**", "");
      for (const l of truncateText(prompt).split("\n")) lines.push(`> ${l}`);
      lines.push("");
    }
    if (answer) {
      lines.push("**Final answer:**", "", demoteHeadings(answer, depth + 2), "");
    }
    return capBlock(lines.join("\n"));
  }

  lines.push("");
  lines.push(buildContextSection(info, messages, cfg, opts, depth + 1));
  lines.push(
    ...buildTranscriptLines(messages, cfg, depth + 1, {
      agent: info.agent,
      from: { agent: from?.agent || "", title: from?.title || "" },
    })
  );
  return capBlock(lines.join("\n"));
}

// ─── Indexes ────────────────────────────────────────────────────────────
// .session-index.json  "<id>::Transcript" → note file name (every session in
//                       a tree maps to the ROOT's note; roots keep the old key)
// .tree-index.json     childId → parentId, so a child can still be placed
//                       when its parent is no longer readable

function getIndexFilePath() {
  const dir = currentLogDir();
  return dir ? path.join(dir, ".session-index.json") : null;
}

function getTreeIndexFilePath() {
  const dir = currentLogDir();
  return dir ? path.join(dir, ".tree-index.json") : null;
}

let tmpCounter = 0;

// Write to a dot-prefixed temp file in the same directory, then rename, so a
// reader never sees a half-written note.
async function atomicWrite(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++tmpCounter}.tmp`);
  try {
    await writeFile(tmp, data);
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function loadJsonObject(file) {
  if (!file) return {};
  try {
    const parsed = JSON.parse(await readFile(file, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Both indexes can be written by more than one machine (a synced vault folder
// used as the log folder of several plugins). A load therefore remembers what
// it read (a hidden snapshot), and a save re-reads the file and applies only the
// entries THIS export added or changed, so another machine's entries written in
// between are kept. The re-read and the rename are not one atomic step, so a
// write landing in that few-millisecond window can still be lost; that is why
// an entry missing from the index is also recovered from the note itself
// (findNoteBySessionId below).
async function loadSnapshotted(file) {
  const obj = await loadJsonObject(file);
  Object.defineProperty(obj, "__base", { value: { ...obj }, enumerable: false });
  return obj;
}

async function saveMerged(file, obj) {
  if (!file) return;
  const fresh = await loadJsonObject(file);
  const base = obj.__base || {};
  for (const [k, v] of Object.entries(obj)) if (base[k] !== v) fresh[k] = v;
  await atomicWrite(file, JSON.stringify(fresh, null, 2));
}

const loadIndex = () => loadSnapshotted(getIndexFilePath());
const loadTreeIndex = () => loadSnapshotted(getTreeIndexFilePath());
const saveIndex = (index) => saveMerged(getIndexFilePath(), index);
const saveTreeIndex = (tree) => saveMerged(getTreeIndexFilePath(), tree);

// ─── Fetch a session through the plugin context ─────────────────────────
// `ctx.session.get()` returns the Session record (with `parentID` and
// `metadata`, https://opencode.ai/docs/api, schema Session.Info) and
// `ctx.session.context()` the flat message list that msgRole/msgParts above
// read. Both are unwrapped defensively in case a client wraps the payload in
// `{ data }`.

const unwrap = (value) =>
  value && typeof value === "object" && !Array.isArray(value) && "data" in value && !("id" in value)
    ? value.data
    : value;

async function fetchMessages(ctx, sessionID) {
  const messageList = unwrap(await ctx.session.context({ sessionID }));
  return Array.isArray(messageList) ? messageList : [];
}

async function fetchSession(ctx, sessionID) {
  const [info, messages] = await Promise.all([
    ctx.session.get({ sessionID }),
    fetchMessages(ctx, sessionID),
  ]);
  return { info: unwrap(info) || {}, messages };
}

// ─── Session tree: parent lookup ────────────────────────────────────────
// Subagent child:      Session.parentID is set.
// OpenChamber child:   parentID is null; metadata.openchamber =
//                      { kind: "operator-child" | "workflow-agent", parentID }.

const MAX_TREE_DEPTH = 32;

function openchamberMeta(info) {
  let meta = info?.metadata;
  if (typeof meta === "string") {
    try {
      meta = JSON.parse(meta);
    } catch {
      meta = null;
    }
  }
  const oc = meta && typeof meta === "object" ? meta.openchamber : null;
  return oc && typeof oc === "object" ? oc : {};
}

function parentIdOf(info) {
  if (!info) return null;
  if (typeof info.parentID === "string" && info.parentID) return info.parentID;
  const p = openchamberMeta(info).parentID;
  return typeof p === "string" && p ? p : null;
}

function kindOf(info, isRoot) {
  if (isRoot) return "root";
  const k = openchamberMeta(info).kind;
  if (k === "workflow-agent" || k === "operator-child") return k;
  return "subagent";
}

async function getInfo(ctx, id, cache) {
  if (cache.has(id)) return cache.get(id);
  let info = null;
  try {
    const raw = unwrap(await ctx.session.get({ sessionID: id }));
    if (raw && typeof raw === "object") info = raw;
  } catch {
    // unreadable: handled by the caller
  }
  cache.set(id, info);
  return info;
}

// Root-first chain [root, ..., sessionId]. An unreadable ancestor is followed
// through the tree index; with no entry there it becomes the root. A cycle or
// excessive depth stops the walk, so the node reached last is the root.
async function resolveChain(ctx, sessionId, treeIndex, cache = new Map()) {
  const chain = [];
  const seen = new Set();
  let cur = sessionId;
  while (cur && !seen.has(cur) && chain.length < MAX_TREE_DEPTH) {
    seen.add(cur);
    const info = await getInfo(ctx, cur, cache);
    if (!info && cur === sessionId) throw new Error(`session ${sessionId} is not readable`);
    const parentId = info ? parentIdOf(info) : treeIndex[cur] || null;
    chain.unshift({ id: cur, info, parentId });
    cur = parentId;
  }
  return chain;
}

// ─── Note layout: marker grammar ────────────────────────────────────────
//   <!-- session:<id> begin kind=<root|subagent|operator-child|workflow-agent> -->
//   ... block body, then the children's blocks (nested, creation order) ...
//   <!-- session:<id> end -->
// Markers sit alone on a line starting at column 0. Marker-like text inside
// message content is defused with a zero-width space after "<".

const BEGIN_RE = /^<!-- session:(\S+) begin kind=([\w-]+) -->$/;
const END_RE = /^<!-- session:(\S+) end -->$/;

const beginMarker = (id, kind) => `<!-- session:${id} begin kind=${kind} -->`;
const endMarker = (id) => `<!-- session:${id} end -->`;
const regionHeader = (isRoot) => (isRoot ? "## Sub-sessions" : "**Sub-sessions**");

const neutralizeMarkers = (text) => text.replace(/^<!--(?=\s*session:)/gm, "<​!--");

function parseBlocks(lines) {
  const stack = [];
  const tops = [];
  const byId = new Map();
  const unclosed = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (!line.startsWith("<!-- session:")) continue;
    const b = BEGIN_RE.exec(line);
    if (b) {
      const node = { id: b[1], kind: b[2], start: i, end: -1, closed: false, children: [] };
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(node);
      else tops.push(node);
      stack.push(node);
      if (!byId.has(node.id)) byId.set(node.id, node);
      continue;
    }
    const e = END_RE.exec(line);
    if (!e) continue;
    let idx = -1;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].id === e[1]) {
        idx = k;
        break;
      }
    }
    if (idx < 0) continue;
    for (let k = stack.length - 1; k > idx; k--) {
      stack[k].end = i - 1;
      unclosed.push(stack[k]);
    }
    stack[idx].end = i;
    stack[idx].closed = true;
    stack.length = idx;
  }
  for (const node of stack) {
    node.end = lines.length - 1;
    unclosed.push(node);
  }
  return { tops, byId, unclosed };
}

// Add the missing end markers of a malformed file so every block is closed.
function repairMarkers(lines) {
  const { unclosed } = parseBlocks(lines);
  if (!unclosed.length) return lines;
  const out = lines.slice();
  unclosed.sort((a, b) => b.end - a.end || a.start - b.start);
  for (const n of unclosed) out.splice(n.end + 1, 0, endMarker(n.id));
  return out;
}

// ─── Front matter helpers ───────────────────────────────────────────────

function frontMatterEnd(lines) {
  if (lines[0]?.trimEnd() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) if (lines[i].trimEnd() === "---") return i;
  return -1;
}

function frontMatterKeys(inner) {
  const map = new Map();
  let cur = null;
  for (const line of inner) {
    const m = /^([A-Za-z_][\w-]*):/.exec(line);
    if (m) {
      cur = [line];
      map.set(m[1], cur);
    } else if (cur && /^(\s|-\s)/.test(line)) {
      cur.push(line);
    } else {
      cur = null;
    }
  }
  return map;
}

// Fresh fields win; fields the plugin does not write (for example ones a
// migration added) are carried over.
function mergeFrontMatter(fresh, oldLines) {
  const end = frontMatterEnd(oldLines);
  if (end < 0) return fresh;
  const freshInner = fresh.slice(1, -1);
  const freshKeys = new Set(frontMatterKeys(freshInner).keys());
  const extras = [];
  for (const [key, block] of frontMatterKeys(oldLines.slice(1, end))) {
    if (!freshKeys.has(key) && key !== "children") extras.push(...block);
  }
  return ["---", ...freshInner, ...extras, "---"];
}

function setChildrenLine(prefix, ids) {
  const end = frontMatterEnd(prefix);
  if (end < 0) return prefix;
  const line = `children: [${ids.join(", ")}]`;
  const out = prefix.slice();
  const idx = out.findIndex((l, i) => i > 0 && i < end && /^children:/.test(l));
  if (idx < 0) {
    out.splice(end, 0, line);
    return out;
  }
  let j = idx + 1;
  while (j < end && /^(\s|-\s)/.test(out[j])) j++;
  out.splice(idx, j - idx, line);
  return out;
}

// ─── Block upsert ───────────────────────────────────────────────────────

function childCreatedMs(lines, node) {
  const stop = node.children.length ? node.children[0].start : node.end;
  for (let i = node.start + 1; i < stop; i++) {
    const m = /^- \*\*Created:\*\* (\S+)$/.exec(lines[i].trimEnd());
    if (m) return Date.parse(m[1]);
  }
  return NaN;
}

// spec: { id, kind, own, parentId?, created?, frontMatter? (root only) }
// Replaces only spec.id's own content, keeping its children's blocks as they
// are; inserts the block under its parent (creation order) when missing.
function upsertBlock(lines, spec) {
  const tree = parseBlocks(lines);
  const own = neutralizeMarkers(spec.own).split("\n");
  const isRoot = spec.kind === "root";
  const ex = tree.byId.get(spec.id);

  if (ex) {
    const out = [beginMarker(spec.id, spec.kind), ...own];
    if (ex.children.length) {
      out.push("", regionHeader(isRoot), "");
      out.push(...lines.slice(ex.children[0].start, ex.children[ex.children.length - 1].end + 1));
      out.push("");
    }
    out.push(endMarker(spec.id));
    let before = lines.slice(0, ex.start);
    if (isRoot && spec.frontMatter) {
      const end = frontMatterEnd(before);
      before =
        end < 0
          ? [...spec.frontMatter, "", ...before]
          : [...mergeFrontMatter(spec.frontMatter, before), ...before.slice(end + 1)];
    }
    return [...before, ...out, ...lines.slice(ex.end + 1)];
  }

  const block = [beginMarker(spec.id, spec.kind), ...own, endMarker(spec.id)];

  if (isRoot) {
    // New root: any blocks already in the file (a migration's) nest under it.
    const out = [...(spec.frontMatter || []), "", beginMarker(spec.id, "root"), ...own];
    if (tree.tops.length) {
      out.push("", regionHeader(true), "");
      out.push(...lines.slice(tree.tops[0].start, tree.tops[tree.tops.length - 1].end + 1));
      out.push("");
    }
    out.push(endMarker(spec.id));
    return out;
  }

  const parent = spec.parentId ? tree.byId.get(spec.parentId) : null;
  if (!parent) throw new Error(`parent block ${spec.parentId} missing for ${spec.id}`);

  const createdMs = Date.parse(spec.created);
  const later = Number.isNaN(createdMs)
    ? undefined
    : parent.children.find((c) => childCreatedMs(lines, c) > createdMs);
  let at;
  let insert;
  if (later) {
    at = later.start;
    insert = [...block, ""];
  } else if (parent.children.length) {
    at = parent.children[parent.children.length - 1].end + 1;
    insert = ["", ...block];
  } else {
    at = parent.end;
    insert = ["", regionHeader(parent.kind === "root"), "", ...block, ""];
  }
  return [...lines.slice(0, at), ...insert, ...lines.slice(at)];
}

// Keep the root's `children:` front matter field in step with its blocks.
function syncChildrenField(lines, rootId) {
  const root = parseBlocks(lines).byId.get(rootId);
  if (!root) return lines;
  const ids = root.children.map((c) => c.id);
  const prefix = lines.slice(0, root.start);
  const patched = setChildrenLine(prefix, ids);
  return patched === prefix ? lines : [...patched, ...lines.slice(root.start)];
}

// ─── Workflow run table ─────────────────────────────────────────────────
// A session that started a workflow run has up to 200 agent blocks under it.
// A one-row-per-agent overview sits above them, rebuilt from the blocks on
// every write (so it can never drift) between its own markers.

const TABLE_BEGIN = "<!-- run-table begin -->";
const TABLE_END = "<!-- run-table end -->";
const TABLE_MIN_AGENTS = 2;

const cell = (s) => String(s || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim() || "-";

function runRow(lines, node) {
  const stop = node.children.length ? node.children[0].start : node.end;
  const row = { id: node.id, title: "", agent: "", model: "", tokens: "", tin: 0, tout: 0 };
  for (let i = node.start + 1; i < Math.min(stop, node.start + 14); i++) {
    const l = lines[i].trimEnd();
    let m;
    if (!row.title && (m = /^#{2,6} \S+ (.+)$/.exec(l))) row.title = m[1];
    else if ((m = /^- \*\*Agent:\*\* (.+)$/.exec(l))) row.agent = m[1];
    else if ((m = /^- \*\*Model:\*\* (.+)$/.exec(l))) row.model = m[1];
    else if ((m = /^- \*\*Tokens:\*\* (.+)$/.exec(l))) {
      row.tokens = m[1];
      row.tin = Number(/in (\d+)/.exec(m[1])?.[1] || 0);
      row.tout = Number(/out (\d+)/.exec(m[1])?.[1] || 0);
    }
  }
  return row;
}

function withRunTables(lines) {
  const { byId } = parseBlocks(lines);
  const nodes = [];
  const walk = (n) => {
    nodes.push(n);
    n.children.forEach(walk);
  };
  for (const n of byId.values()) if (!nodes.includes(n)) walk(n);
  // Later nodes first: edits then never shift an earlier node's positions.
  nodes.sort((a, b) => b.start - a.start);
  let out = lines;
  for (const node of nodes) {
    if (!node.children.length) continue;
    const first = node.children[0].start;
    // Drop a previous table sitting between this block's text and its children.
    let b = -1;
    for (let i = first - 1; i > node.start; i--) {
      if (out[i].trimEnd() === TABLE_BEGIN) {
        b = i;
        break;
      }
    }
    let at = first;
    if (b >= 0) {
      let e = b;
      while (e < first && out[e].trimEnd() !== TABLE_END) e++;
      if (e < first) {
        const removed = e + 1 + (out[e + 1]?.trim() === "" ? 1 : 0) - b;
        out = [...out.slice(0, b), ...out.slice(b + removed)];
        at = first - removed;
      }
    }
    const agents = node.children.filter((c) => c.kind === "workflow-agent");
    if (agents.length < TABLE_MIN_AGENTS) continue;
    const rows = agents.map((c) => runRow(lines, c));
    const sumIn = rows.reduce((s, r) => s + r.tin, 0);
    const sumOut = rows.reduce((s, r) => s + r.tout, 0);
    const table = [
      TABLE_BEGIN,
      `**Workflow agents: ${agents.length}**${sumIn || sumOut ? ` · tokens in ${sumIn}, out ${sumOut}` : ""}`,
      "",
      "| # | Agent task | Agent | Model | Tokens | Session |",
      "|---|---|---|---|---|---|",
      ...rows.map(
        (r, i) => `| ${i + 1} | ${cell(r.title)} | ${cell(r.agent)} | ${cell(r.model)} | ${cell(r.tokens)} | \`${r.id}\` |`
      ),
      TABLE_END,
      "",
    ];
    out = [...out.slice(0, at), ...table, ...out.slice(at)];
  }
  return out;
}

// ─── File name for a tree note ──────────────────────────────────────────────

async function readTextOrNull(file) {
  try {
    return await readFile(file, "utf-8");
  } catch {
    return null;
  }
}

function frontMatterSessionId(text) {
  const m = /^session_id:\s*(.+?)\s*$/m.exec(text.slice(0, 4000));
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return typeof v === "string" ? v : m[1];
  } catch {
    return m[1];
  }
}

// A file already holding a different root's note is never overwritten.
async function avoidCollision(logDir, desired, rootId, previous) {
  if (desired === previous) return desired;
  const text = await readTextOrNull(path.join(logDir, desired));
  if (text === null) return desired;
  if (frontMatterSessionId(text) === rootId) return desired;
  return desired.replace(/\.md$/i, ` (${rootId.slice(-6)}).md`);
}

// Recover a root session's note when its index entry is missing (lost to a
// concurrent write, a hand-edited index, a moved vault): look for a transcript
// note whose front matter has this session_id. Without this, the plugin would
// write a second note. Runs only for a root with no index entry, reads the first
// 4 KB of each .md file. Skips dot folders, `_merged` (retired flat copies) and
// "... Summary.md" (standalone summary notes carry the same session_id).
// Returns the path relative to the log folder, with "/" separators, or null.
const FIND_MAX_FILES = 20000;

async function findNoteBySessionId(logDir, sessionId) {
  let seen = 0;
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try {
      entries = await readdir(path.join(logDir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== "_merged") stack.push(relPath);
        continue;
      }
      if (!e.isFile() || !/\.md$/i.test(e.name) || / Summary\.md$/i.test(e.name)) continue;
      if (++seen > FIND_MAX_FILES) return null;
      try {
        const fh = await open(path.join(logDir, relPath), "r");
        try {
          const buf = Buffer.alloc(4000);
          const { bytesRead } = await fh.read(buf, 0, 4000, 0);
          if (frontMatterSessionId(buf.toString("utf8", 0, bytesRead)) === sessionId) return relPath;
        } finally {
          await fh.close();
        }
      } catch {
        // unreadable file: not ours
      }
    }
  }
  return null;
}

// ─── Export one session → update the root's note ────────────────────────
// Returns the absolute path written, or null when skipped.

async function writeSessionNote(ctx, sessionId, cfg, opts = {}) {
  if (!cfg.vaultPath) return null;
  await assertVaultUsable(cfg);
  // Summary-only notes stay one standalone note per session.
  if (opts.transcript === false) return writeStandaloneNote(ctx, sessionId, cfg, opts);
  return writeTreeNote(ctx, sessionId, cfg, opts);
}

function noteTokens(info, rootId) {
  const createdMs = info?.time?.created || Date.now();
  return {
    date: new Date(createdMs).toISOString().slice(0, 10),
    title: sanitizeTitle(info?.title || rootId),
    hostname: sanitizeTitle(os.hostname().split(".")[0]),
    sessionId: rootId,
  };
}

async function writeTreeNote(ctx, sessionId, cfg, opts) {
  const logDir = resolveLogDir(cfg.vaultPath, cfg.logSubdir);
  await mkdir(logDir, { recursive: true });

  const [index, treeIndex] = await Promise.all([loadIndex(), loadTreeIndex()]);
  const cache = new Map();
  const chain = await resolveChain(ctx, sessionId, treeIndex, cache);
  const root = chain[0];
  const rootIsTarget = chain.length === 1;
  const rootKey = `${root.id}::Transcript`;
  let previous = index[rootKey];
  if (!previous) {
    const found = await findNoteBySessionId(logDir, root.id);
    if (found) {
      previous = found;
      await logToFile(`adopted existing note ${found} for ${root.id} (its index entry was missing)`);
    }
  }

  // Folder: an existing note stays where it is; a new one goes into its
  // project's folder (or flat when project folders are off).
  const project = root.info ? await projectNameFor(sessionDirectory(root.info)) : UNSORTED;
  const folder = previous ? path.posix.dirname(previous) : cfg.projectFolders ? project : ".";

  // Name: from the root's title when the root itself is exported (renames
  // follow title changes, as before); a child export reuses the root's note.
  let filename;
  if (previous && !rootIsTarget && !opts.filename) {
    filename = previous;
  } else {
    const tokens = noteTokens(root.info, root.id);
    const base = opts.filename
      ? buildFilename(String(opts.filename), tokens)
      : `${buildFilename(cfg.filenameFormat, tokens).replace(/\.md$/i, "")} Transcript.md`;
    const desired = folder === "." ? base : path.posix.join(folder, base);
    filename = await avoidCollision(logDir, desired, root.id, previous);
  }

  let text = null;
  if (previous && previous !== filename) text = await readTextOrNull(path.join(logDir, previous));
  if (text === null) text = await readTextOrNull(path.join(logDir, filename));
  let lines = repairMarkers(text ? text.split("\n") : []);

  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    const isTarget = i === chain.length - 1;
    if (!isTarget && parseBlocks(lines).byId.has(node.id)) continue;

    const isRoot = i === 0;
    const kind = kindOf(node.info, isRoot);
    let info = node.info;
    let messages = [];
    if (info) {
      try {
        messages = await fetchMessages(ctx, node.id);
      } catch (err) {
        if (isTarget) throw err;
        await logToFile(`ancestor ${node.id} messages unreadable: ${errText(err)}`);
      }
    }

    let own;
    if (!info) {
      info = { id: node.id, title: node.id };
      own = `## ⚠️ Session unreadable\n\nsession_id: ${node.id}\n`;
    } else if (isRoot) {
      own = renderRootOwn(info, messages, cfg, isTarget ? opts : {});
    } else {
      own = renderChildOwn(info, messages, cfg, isTarget ? opts : {}, i, kind, chain[i - 1].info);
    }

    lines = upsertBlock(lines, {
      id: node.id,
      kind,
      own,
      parentId: isRoot ? null : chain[i - 1].id,
      created: new Date(info.time?.created || Date.now()).toISOString(),
      frontMatter: isRoot ? buildFrontMatterLines(info, project === UNSORTED ? "" : project) : undefined,
    });
  }
  lines = withRunTables(syncChildrenField(lines, root.id));

  const fullPath = path.join(logDir, filename);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await atomicWrite(fullPath, lines.join("\n"));

  if (previous && previous !== filename) {
    await unlink(path.join(logDir, previous)).catch(() => {});
    for (const key of Object.keys(index)) if (index[key] === previous) index[key] = filename;
  }
  for (const node of chain) index[`${node.id}::Transcript`] = filename;
  await saveIndex(index);

  for (let i = 1; i < chain.length; i++) treeIndex[chain[i].id] = chain[i - 1].id;
  if (chain.length > 1) await saveTreeIndex(treeIndex);

  return fullPath;
}

// Summary notes: one standalone file per session, exactly as before the tree.
async function writeStandaloneNote(ctx, sessionId, cfg, opts) {
  const { info, messages } = await fetchSession(ctx, sessionId);
  const { markdown, title, createdMs } = messagesToMarkdown(info, messages, cfg, opts);

  const dateStr = new Date(createdMs).toISOString().slice(0, 10);
  const safeTitle = sanitizeTitle(title);

  const kind = "Summary";
  const tokens = {
    date: dateStr,
    title: safeTitle,
    hostname: sanitizeTitle(os.hostname().split(".")[0]),
    sessionId,
  };

  let filename;
  if (opts.filename) {
    filename = buildFilename(String(opts.filename), tokens);
  } else {
    const base = buildFilename(cfg.filenameFormat, tokens).replace(/\.md$/i, "");
    filename = `${base} ${kind}.md`;
  }

  const logDir = resolveLogDir(cfg.vaultPath, cfg.logSubdir);
  await mkdir(logDir, { recursive: true });

  const indexKey = `${sessionId}::${kind}`;
  const index = await loadIndex();
  const previousFilename = index[indexKey];
  // Same folder rule as tree notes: an existing note stays, a new one goes
  // into its project's folder.
  const folder = previousFilename
    ? path.posix.dirname(previousFilename)
    : cfg.projectFolders
      ? await projectNameFor(sessionDirectory(info))
      : ".";
  if (folder !== ".") filename = path.posix.join(folder, filename);
  if (previousFilename && previousFilename !== filename) {
    await unlink(path.join(logDir, previousFilename)).catch(() => {});
  }

  const fullPath = path.join(logDir, filename);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await atomicWrite(fullPath, markdown);

  index[indexKey] = filename;
  await saveIndex(index);

  return fullPath;
}

// ─── Shared state across plugin instances ───────────────────────────────
// setup() runs once per location, so one process can hold several instances.
// They share one write queue (the session index is read-modify-write, so
// writes must not interleave) and one set of seen event ids (every instance
// receives every event; only the first handles it).

const GLOBAL_KEY = "__opencodeObsidianExportShared";

function shared() {
  return (globalThis[GLOBAL_KEY] ??= { queue: Promise.resolve(), seen: new Set() });
}

function enqueueWrite(fn) {
  const state = shared();
  const next = state.queue.then(fn);
  state.queue = next.catch(() => {});
  return next;
}

// True the first time an event id is seen process-wide.
function firstSight(eventId) {
  if (!eventId) return true;
  const { seen } = shared();
  if (seen.has(eventId)) return false;
  seen.add(eventId);
  if (seen.size > 2000) {
    for (const id of seen) {
      seen.delete(id);
      if (seen.size <= 1500) break;
    }
  }
  return true;
}

// ─── Tool definition ────────────────────────────────────────────────────

const TOOL_NAME = "export_to_obsidian";

const TOOL_DESCRIPTION =
  "Export the current (or a specified) opencode session to the " +
  "Obsidian vault as a markdown note. Before calling, WRITE a concise " +
  "narrative `summary` of the session so a future agent can resume " +
  "without re-reading the whole transcript: what the goal was, what " +
  "was actually done, key decisions/gotchas, the current state, and " +
  "clear next steps. Use when the user asks to save/export/sync the " +
  "session to Obsidian.";

const TOOL_INPUT = {
  type: "object",
  properties: {
    sessionId: {
      type: "string",
      description: "Session id to export. Omit to export the current session.",
    },
    summary: {
      type: "string",
      description:
        "A concise narrative summary YOU (the agent) write for the " +
        "note's Agent Context block. Cover: goal, what was done, key " +
        "decisions/gotchas, current state, and next steps. Markdown " +
        "allowed. Omit only if there is genuinely nothing to summarize.",
    },
    transcript: {
      type: "boolean",
      description:
        "true (default) writes the full transcript note. false writes a " +
        "summary-only note (Agent Context block, no message dump).",
    },
    filename: {
      type: "string",
      description:
        "Optional filename override. Tokens {date} {hostname} {title} " +
        "{sessionId} are expanded; '.md' is added if missing.",
    },
  },
  additionalProperties: false,
};

// Manual export trigger, so the user or agent can export on demand. Always
// returns a message, never throws.
async function executeExport(ctx, input, context) {
  try {
    const currentCfg = getConfig();
    if (!currentCfg.vaultPath) {
      return (
        "No Obsidian vault is configured, so nothing was exported. Set vaultPath in the plugin " +
        `options, in ${configWhere()}, or export OBSIDIAN_VAULT_PATH.`
      );
    }

    const sid = input?.sessionId || context?.sessionID;
    if (!sid) return "No session id available. Pass sessionId explicitly.";

    try {
      const written = await enqueueWrite(() =>
        writeSessionNote(ctx, sid, currentCfg, {
          summary: input?.summary,
          transcript: input?.transcript,
          filename: input?.filename,
        })
      );
      return written
        ? `Exported session ${sid} → ${written}`
        : `Nothing written for session ${sid}.`;
    } catch (err) {
      await logError(`manual:${String(err?.message).slice(0, 120)}`, `manual export failed for ${sid}: ${errText(err)}`);
      return `Export failed for ${sid}: ${err?.message || err}`;
    }
  } catch (err) {
    return `Export failed: ${err?.message || err}`;
  }
}

// ─── Auto export on finished turn ───────────────────────────────────────
// Only a successful run counts (V2 emits session.execution.failed and
// .interrupted separately), matching opencode-autotitle.js.

const DONE_EVENTS = new Set(["session.execution.succeeded"]);

const eventProps = (event) => event?.data ?? event?.properties ?? {};

async function autoExport(ctx, sid) {
  try {
    const currentCfg = getConfig();
    if (!currentCfg.vaultPath) return; // reported at startup and on every config change
    await enqueueWrite(() => writeSessionNote(ctx, sid, currentCfg));
  } catch (err) {
    await logError(`auto:${String(err?.message).slice(0, 120)}`, `auto export failed for ${sid}: ${errText(err)}`);
  }
}

// Sleep that ends early (and leaves no timer behind) when `signal` aborts.
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const RESTART_BACKOFF_MS = { start: 1000, max: 60_000 };

// Runs until `signal` aborts. Resolves when the loop has ended.
function subscribeToFinishedTurns(ctx, signal) {
  if (!ctx?.event?.subscribe) {
    void logError("no-subscribe", "ctx.event.subscribe is unavailable; auto export is disabled (the export_to_obsidian tool still works)");
    return Promise.resolve();
  }
  return (async () => {
    let backoff = RESTART_BACKOFF_MS.start;
    while (!signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ types: [...DONE_EVENTS], signal })) {
          if (signal.aborted) break;
          backoff = RESTART_BACKOFF_MS.start;
          try {
            if (!DONE_EVENTS.has(event?.type)) continue;
            if (!firstSight(event.id)) continue;
            const sid = eventProps(event).sessionID;
            if (!sid) continue;
            void autoExport(ctx, sid);
          } catch (err) {
            await logError("event-handler", `event handler: ${errText(err)}`);
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        await logError("event-stream", `event stream: ${errText(err)}`);
      }
      if (signal.aborted) break;
      await abortableSleep(backoff, signal);
      backoff = Math.min(backoff * 2, RESTART_BACKOFF_MS.max);
    }
  })().catch(() => {});
}

// ─── Plugin definition ──────────────────────────────────────────────────
// setup() never throws and the cleanup it returns never throws, so a bad
// config or a failed registration cannot take OpenCode's plugin host down.
// Hot reload: cleanup aborts the event loop (its backoff timer is cleared),
// disposes the tool and drops this instance's entry options. There are no file
// watchers or intervals to leak; the local config is checked by mtime on use.

async function startupReport(cfg) {
  const where = configWhere();
  if (!cfg.vaultPath) {
    await logError(
      "vault-unset",
      `${PKG_NAME} v${PKG_VERSION}: no vaultPath configured, nothing will be written. ` +
        `Set it in the plugin options, in ${where}, or with OBSIDIAN_VAULT_PATH. (${configSummary(cfg)})`
    );
    return;
  }
  const why = await vaultProblem(cfg.vaultPath);
  if (why) {
    await logError(
      "vault-bad",
      `${PKG_NAME} v${PKG_VERSION}: vault ${redactHome(cfg.vaultPath)} ${why}, nothing will be written until it does. (${configSummary(cfg)})`
    );
    return;
  }
  await logToFile(`${PKG_NAME} v${PKG_VERSION} loaded. ${configSummary(cfg)}`);
}

const plugin = {
  id: "obsidian-export",
  async setup(ctx) {
    const abort = new AbortController();
    const registrations = [];
    let loop = Promise.resolve();
    const mine = ctx?.options;

    try {
      setPluginOptions(mine);
      CONFIG_NOTES.summary = undefined;
      CONFIG_NOTES.problems = undefined;
      ERROR_SEEN.clear();
      await startupReport(getConfig());

      try {
        registrations.push(
          await ctx.tool.transform((editor) => {
            editor.add({
              name: TOOL_NAME,
              description: TOOL_DESCRIPTION,
              options: { codemode: false },
              input: TOOL_INPUT,
              async execute(input, context) {
                return { content: await executeExport(ctx, input, context) };
              },
            });
          })
        );
      } catch (err) {
        await logError("tool-registration", `tool registration failed: ${errText(err)}`);
      }

      loop = subscribeToFinishedTurns(ctx, abort.signal);
    } catch (err) {
      await logError("setup", `setup failed: ${errText(err)}`);
    }

    return async () => {
      try {
        abort.abort();
        // The loop ends as soon as the abort is seen; do not wait forever on a
        // subscription that ignores the signal.
        let timer;
        await Promise.race([loop, new Promise((r) => (timer = setTimeout(r, 1000)))]);
        clearTimeout(timer);
        for (const reg of registrations) {
          try {
            await reg?.dispose?.();
          } catch {}
        }
        if (ENTRY_OPTIONS === mine) setPluginOptions(undefined);
      } catch {}
    };
  },
};

// Internals for standalone tests; non-enumerable so the loader never sees it.
Object.defineProperty(plugin, "__test", {
  value: {
    PKG_VERSION,
    getConfig,
    resolveConfig,
    readConfigFile,
    configSummary,
    configFilePath,
    configFileCandidates,
    fallbackLogPath,
    vaultProblem,
    logToFile,
    logError,
    flushLog: () => LOG_CHAIN,
    resolveLogDir,
    setPluginOptions,
    abortableSleep,
    subscribeToFinishedTurns,
    sanitizeTitle,
    buildFilename,
    messagesToMarkdown,
    writeSessionNote,
    writeTreeNote,
    writeStandaloneNote,
    resolveChain,
    parseBlocks,
    upsertBlock,
    repairMarkers,
    withRunTables,
    projectNameFor,
    buildTranscriptLines,
    demoteHeadings,
    buildContextSection,
    buildFrontMatterLines,
    renderChildOwn,
    capBlock,
    enqueueWrite,
    firstSight,
    executeExport,
    autoExport,
    fetchSession,
    TOOL_INPUT,
  },
  enumerable: false,
});

export default plugin;
