import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { fakeCtx, loadPlugin, sandbox } from "./helpers.mjs";

const sb = await sandbox("obsidian-export-config");
const { plugin, T } = await loadPlugin();
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf-8"));

const logPath = (sub = "OpenCode-Logs") => path.join(sb.vault, sub, ".plugin.log");
const lines = (text) => text.split("\n").filter(Boolean);

beforeEach(async () => {
  await T.flushLog(); // log lines queued by the previous test must not land in this one's files
  sb.resetEnv();
  await sb.writeConfig({}); // an empty local file, so a missing one is not noise
  await rm(sb.fallbackLog, { force: true });
  await rm(sb.vault, { recursive: true, force: true });
  await mkdir(sb.vault, { recursive: true });
  T.setPluginOptions(undefined);
});
after(() => sb.cleanup());

test("package.json and the plugin report the same version", () => {
  assert.equal(T.PKG_VERSION, pkg.version);
});

// ─── precedence: entry options > local file > env > defaults ────────────

test("defaults when nothing is configured", () => {
  const c = T.getConfig();
  assert.equal(c.vaultPath, undefined);
  assert.equal(c.logSubdir, "OpenCode-Logs");
  assert.equal(c.userName, "You");
  assert.equal(c.assistantName, "Assistant");
  assert.equal(c.sessionPrefix, "Session");
  assert.equal(c.filenameFormat, "{date} - {title}");
  assert.equal(c.projectFolders, true);
  assert.ok(Object.values(c.sources).every((s) => s === "default"));
  assert.deepEqual(c.problems, []);
});

test("env layer", () => {
  sb.env.OBSIDIAN_VAULT_PATH = "/env/vault";
  sb.env.OPENCODE_LOG_SUBDIR = "EnvLogs";
  sb.env.OPENCODE_USER_NAME = "EnvUser";
  sb.env.OPENCODE_PROJECT_FOLDERS = "off";
  const c = T.getConfig();
  assert.equal(c.vaultPath, "/env/vault");
  assert.equal(c.logSubdir, "EnvLogs");
  assert.equal(c.userName, "EnvUser");
  assert.equal(c.projectFolders, false);
  assert.equal(c.sources.vaultPath, "env");
  assert.equal(c.sources.assistantName, "default");
});

test("local file beats env; keys the file omits still come from env", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = "/env/vault";
  sb.env.OPENCODE_LOG_SUBDIR = "EnvLogs";
  sb.env.OPENCODE_FILENAME_FORMAT = "{title}";
  await sb.writeConfig({ vaultPath: "/file/vault", logSubdir: "_Shared/Nested", userName: "FileUser" });
  const c = T.getConfig();
  assert.equal(c.vaultPath, "/file/vault");
  assert.equal(c.logSubdir, "_Shared/Nested", "nested subfolders are allowed");
  assert.equal(c.userName, "FileUser");
  assert.equal(c.filenameFormat, "{title}");
  assert.deepEqual(
    [c.sources.vaultPath, c.sources.logSubdir, c.sources.filenameFormat, c.sources.assistantName],
    ["file", "file", "env", "default"]
  );
});

test("entry options beat the local file and env", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = "/env/vault";
  sb.env.OPENCODE_USER_NAME = "EnvUser";
  await sb.writeConfig({ vaultPath: "/file/vault", logSubdir: "FileLogs", userName: "FileUser" });
  T.setPluginOptions({ vaultPath: "/entry/vault", projectFolders: false });
  const c = T.getConfig();
  assert.equal(c.vaultPath, "/entry/vault");
  assert.equal(c.projectFolders, false);
  assert.equal(c.logSubdir, "FileLogs", "file fills keys the entry omits");
  assert.equal(c.userName, "FileUser", "file beats env");
  assert.deepEqual([c.sources.vaultPath, c.sources.logSubdir, c.sources.projectFolders], ["options", "file", "options"]);
});

test("blank and null values mean 'not set in this layer'", async () => {
  sb.env.OPENCODE_LOG_SUBDIR = "EnvLogs";
  await sb.writeConfig({ logSubdir: "   ", userName: null });
  T.setPluginOptions({ logSubdir: "" });
  const c = T.getConfig();
  assert.equal(c.logSubdir, "EnvLogs");
  assert.equal(c.userName, "You");
  assert.deepEqual(c.problems, []);
});

test("~ expands to the home folder", async () => {
  await sb.writeConfig({ vaultPath: "~/Brain" });
  assert.equal(T.getConfig().vaultPath, path.join(sb.home, "Brain"));
  assert.equal(T.resolveLogDir("~/Brain", "L"), path.join(sb.home, "Brain", "L"));
});

test("default local file lives in ~/.config/opencode when OBSIDIAN_EXPORT_CONFIG is unset", () => {
  delete sb.env.OBSIDIAN_EXPORT_CONFIG;
  const { file, explicit } = T.configFilePath();
  assert.equal(file, path.join(sb.home, ".config", "opencode", "obsidian-export.json"));
  assert.equal(explicit, false);
});

// ─── validation: bad input never throws and falls back, one log line ────

test("malformed JSON file: ignored as a whole, env used, one clear log line", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
  await sb.writeConfig("{ not json");
  const cleanup = await plugin.setup(fakeCtx());
  for (let i = 0; i < 3; i++) {
    const c = T.getConfig();
    assert.equal(c.vaultPath, sb.vault);
    assert.equal(c.sources.vaultPath, "env");
    assert.equal(c.configFile.status, "invalid");
  }
  await T.flushLog();
  await cleanup();
  const errors = lines(await sb.read(logPath())).filter((l) => /not valid JSON/.test(l));
  assert.equal(errors.length, 1, "logged once, not once per call");
  assert.match(errors[0], /ERROR config: 1 problem\(s\)/);
  assert.ok(!errors[0].includes(sb.home), "home folder is redacted");
});

test("a JSON file that is not an object is ignored", async () => {
  await sb.writeConfig("[1, 2]");
  const c = T.getConfig();
  assert.equal(c.vaultPath, undefined);
  assert.equal(c.configFile.status, "invalid");
  assert.match(c.problems[0], /must contain a JSON object/);
});

test("invalid values and unknown keys: ignored per key, next layer or default wins, one log line", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
  await sb.writeConfig({ filenameFormat: "{nope}", projectFolders: "maybe", userName: "FileUser" });
  const cleanup = await plugin.setup(
    fakeCtx({ options: { vaultPath: "relative/path", logSubdir: "../escape", assistantName: 5, bogusKey: 1 } })
  );
  const c = T.getConfig();
  assert.equal(c.vaultPath, sb.vault, "bad entry vaultPath falls through to env");
  assert.equal(c.sources.vaultPath, "env");
  assert.equal(c.logSubdir, "OpenCode-Logs");
  assert.equal(c.assistantName, "Assistant");
  assert.equal(c.filenameFormat, "{date} - {title}");
  assert.equal(c.projectFolders, true);
  assert.equal(c.userName, "FileUser", "valid keys of the same layer still apply");
  assert.equal(c.problems.length, 6);
  await T.flushLog();
  await cleanup();
  const errors = lines(await sb.read(logPath())).filter((l) => l.includes("ERROR config:"));
  assert.equal(errors.length, 1);
  for (const needle of ["entry options vaultPath", "logSubdir", "assistantName", "unknown key(s) ignored: bogusKey", "{nope}", "projectFolders"]) {
    assert.ok(errors[0].includes(needle), `missing ${needle} in: ${errors[0]}`);
  }
});

test("filenameFormat with path separators is rejected; tool filenames cannot escape the folder", () => {
  T.setPluginOptions({ filenameFormat: "../{title}" });
  const c = T.getConfig();
  assert.equal(c.filenameFormat, "{date} - {title}");
  assert.match(c.problems[0], /path separators/);
  const name = T.buildFilename("../../x/{title}", { title: "T", date: "d", hostname: "h", sessionId: "s" });
  assert.ok(!/[\\/]/.test(name), name);
});

test("junk entry options are ignored without throwing", () => {
  sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
  for (const bad of [null, undefined, "str", 5, [1], true]) {
    T.setPluginOptions(bad);
    assert.equal(T.getConfig().vaultPath, sb.vault);
  }
});

test("OBSIDIAN_EXPORT_CONFIG pointing at a missing file is reported", async () => {
  await rm(sb.cfgFile);
  const c = T.getConfig();
  assert.equal(c.configFile.status, "absent");
  assert.match(c.problems[0], /OBSIDIAN_EXPORT_CONFIG points to .*does not exist/);
});

// ─── where the local file is looked for ─────────────────────────────────

test("local file location: home default, then OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME; explicit variable wins", async () => {
  delete sb.env.OBSIDIAN_EXPORT_CONFIG;
  const homeFile = path.join(sb.home, ".config", "opencode", "obsidian-export.json");
  const dirFile = path.join(sb.root, "ocdir", "obsidian-export.json");
  const xdgFile = path.join(sb.root, "xdg", "opencode", "obsidian-export.json");
  await mkdir(path.dirname(dirFile), { recursive: true });
  await mkdir(path.dirname(xdgFile), { recursive: true });
  sb.env.OPENCODE_CONFIG_DIR = path.dirname(dirFile);
  sb.env.XDG_CONFIG_HOME = path.join(sb.root, "xdg");

  // nothing exists: the default (home) path, absent, not "explicit" (no noise)
  let f = T.configFilePath();
  assert.deepEqual(f, { file: homeFile, explicit: false });
  assert.equal(T.getConfig().configFile.status, "absent");
  assert.deepEqual(T.getConfig().problems, []);

  await writeFile(xdgFile, JSON.stringify({ vaultPath: sb.vault, logSubdir: "FromXdg" }));
  assert.equal(T.configFilePath().file, xdgFile);
  assert.equal(T.getConfig().logSubdir, "FromXdg");
  assert.equal(T.getConfig().sources.logSubdir, "file");

  await writeFile(dirFile, JSON.stringify({ vaultPath: sb.vault, logSubdir: "FromDir" }));
  assert.equal(T.configFilePath().file, dirFile, "OPENCODE_CONFIG_DIR before XDG_CONFIG_HOME");
  assert.equal(T.getConfig().logSubdir, "FromDir");

  await mkdir(path.dirname(homeFile), { recursive: true });
  await writeFile(homeFile, JSON.stringify({ vaultPath: sb.vault, logSubdir: "FromHome" }));
  assert.equal(T.configFilePath().file, homeFile, "the home default wins when it exists, so machines using it are unchanged");
  assert.equal(T.getConfig().logSubdir, "FromHome");

  sb.env.OBSIDIAN_EXPORT_CONFIG = sb.cfgFile;
  await sb.writeConfig({ vaultPath: sb.vault, logSubdir: "FromExplicit" });
  assert.deepEqual(T.configFilePath(), { file: sb.cfgFile, explicit: true });
  assert.equal(T.getConfig().logSubdir, "FromExplicit");
  await rm(path.join(sb.home, ".config"), { recursive: true, force: true });
});

test("a relative XDG_CONFIG_HOME is ignored; the 'no vault' error names every place to put the file", async () => {
  delete sb.env.OBSIDIAN_EXPORT_CONFIG;
  await rm(path.join(sb.home, ".config"), { recursive: true, force: true }); // left by the previous test
  sb.env.XDG_CONFIG_HOME = "relative/dir";
  sb.env.OPENCODE_CONFIG_DIR = path.join(sb.root, "ocdir2");
  assert.equal(T.configFileCandidates().length, 2);
  const ctx = fakeCtx();
  const cleanup = await plugin.setup(ctx);
  try {
    await T.flushLog();
    const fb = await sb.read(path.join(sb.home, ".config", "opencode", "obsidian-export.log")); // beside the default candidate
    assert.match(fb, /no vaultPath configured.*~\/\.config\/opencode\/obsidian-export\.json or .*ocdir2\/obsidian-export\.json/, fb);
    const out = await ctx.added[0].execute({ sessionId: "ses_X" }, { sessionID: "ses_X" });
    assert.match(out.content, /ocdir2\/obsidian-export\.json/);
  } finally {
    await cleanup(); // never leave the event loop running, whatever the assertions did
  }
});

// ─── reload when the local file changes ─────────────────────────────────

test("local file is re-read when it changes, and ignored once removed", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
  await sb.writeConfig({ logSubdir: "One" });
  const cleanup = await plugin.setup(fakeCtx());
  assert.equal(T.getConfig().logSubdir, "One");

  const a = T.readConfigFile().data;
  assert.equal(T.readConfigFile().data, a, "unchanged file is not re-parsed");

  await sb.writeConfig({ logSubdir: "Two" });
  const future = new Date(Date.now() + 60_000);
  await utimes(sb.cfgFile, future, future); // force a new mtime even on coarse clocks
  assert.equal(T.getConfig().logSubdir, "Two");

  await rm(sb.cfgFile);
  const c = T.getConfig();
  assert.equal(c.logSubdir, "OpenCode-Logs");
  assert.equal(c.vaultPath, sb.vault, "back to env");
  await T.flushLog();
  await cleanup();
  assert.match(await sb.read(logPath("One")), /v2\.6\.0 loaded\..*logSubdir=One \(file\)/);
  assert.match(await sb.read(logPath("Two")), /config reloaded: .*logSubdir=Two \(file\)/);
  assert.match(await sb.read(logPath("OpenCode-Logs")), /config reloaded: .*logSubdir=OpenCode-Logs \(default\)/);
});

// ─── vault problems are visible somewhere readable ──────────────────────

test("no vault configured: error in the fallback log, tool answers instead of throwing", async () => {
  const ctx = fakeCtx();
  const cleanup = await plugin.setup(ctx);
  await T.flushLog();
  assert.match(await sb.read(sb.fallbackLog), /ERROR .*no vaultPath configured, nothing will be written/);
  const out = await ctx.added[0].execute({ sessionId: "ses_X" }, { sessionID: "ses_X" });
  assert.match(out.content, /No Obsidian vault is configured/);
  await cleanup();
});

test("vault folder missing: not created, error in the fallback log, export reports it", async () => {
  const missing = path.join(sb.root, "does-not-exist");
  sb.env.OBSIDIAN_VAULT_PATH = missing;
  const ctx = fakeCtx({ sessions: { ses_X: { info: { id: "ses_X", title: "T", time: { created: 1, updated: 1 } }, messages: [] } } });
  const cleanup = await plugin.setup(ctx);
  const out = await ctx.added[0].execute({ sessionId: "ses_X" }, { sessionID: "ses_X" });
  await T.flushLog();
  assert.match(out.content, /^Export failed for ses_X: vault .* does not exist/);
  assert.equal(existsSync(missing), false, "the vault is never created");
  const fb = await sb.read(sb.fallbackLog);
  assert.match(fb, /ERROR .*vault .* does not exist, nothing will be written/);
  assert.match(fb, /ERROR manual export failed for ses_X/);
  await cleanup();
});

test("vault path is a file: error, nothing written", async () => {
  const f = path.join(sb.root, "afile");
  await writeFile(f, "x");
  sb.env.OBSIDIAN_VAULT_PATH = f;
  const cleanup = await plugin.setup(fakeCtx());
  await T.flushLog();
  assert.match(await sb.read(sb.fallbackLog), /is not a directory/);
  await cleanup();
});

test("vault not writable: error in the fallback log", { skip: process.getuid?.() === 0 }, async () => {
  const ro = path.join(sb.root, "readonly");
  await mkdir(ro);
  await chmod(ro, 0o555);
  try {
    sb.env.OBSIDIAN_VAULT_PATH = ro;
    const cleanup = await plugin.setup(fakeCtx());
    await T.flushLog();
    assert.match(await sb.read(sb.fallbackLog), /is not writable/);
    await cleanup();
  } finally {
    await chmod(ro, 0o755);
  }
});

// ─── startup line ───────────────────────────────────────────────────────

test("one redacted startup line with the layer of each value", async () => {
  await sb.writeConfig({ vaultPath: "~/Brain", filenameFormat: "{hostname} - {title}", userName: "SecretName" });
  const cleanup = await plugin.setup(fakeCtx({ options: { logSubdir: "Sub/Dir" } }));
  await T.flushLog();
  await cleanup();
  const log = await sb.read(logPath("Sub/Dir"));
  const loaded = lines(log).filter((l) => l.includes("loaded."));
  assert.equal(loaded.length, 1);
  assert.match(loaded[0], /opencode-obsidian-export v2\.6\.0 loaded\./);
  assert.ok(loaded[0].includes("vaultPath=~/Brain (file)"), loaded[0]);
  assert.ok(loaded[0].includes("logSubdir=Sub/Dir (options)"), loaded[0]);
  assert.ok(loaded[0].includes('filenameFormat="{hostname} - {title}" (file)'), loaded[0]);
  assert.ok(loaded[0].includes("projectFolders=true (default)"), loaded[0]);
  assert.ok(loaded[0].includes("obsidian-export.json [ok]"), loaded[0]);
  assert.ok(!loaded[0].includes(sb.home), "home folder is redacted");
  assert.ok(!log.includes("SecretName"), "labels are not logged");
});
