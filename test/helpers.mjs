// Shared test setup. Everything lives in a fresh temp dir: HOME, the vault and
// the local config file all point there, so a test can never read or write the
// real vault, the real ~/.config/opencode/obsidian-export.json or anything else
// of the machine it runs on. Import this BEFORE ../index.js.

import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ENV_KEYS = [
  "OBSIDIAN_VAULT_PATH",
  "OPENCODE_LOG_SUBDIR",
  "OPENCODE_USER_NAME",
  "OPENCODE_ASSISTANT_NAME",
  "OPENCODE_SESSION_PREFIX",
  "OPENCODE_FILENAME_FORMAT",
  "OPENCODE_PROJECT_FOLDERS",
  "OBSIDIAN_EXPORT_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
];

export async function sandbox(name = "obsidian-export") {
  const root = await mkdtemp(path.join(os.tmpdir(), `${name}-`));
  const home = path.join(root, "home");
  const vault = path.join(home, "Brain");
  const cfgDir = path.join(root, "cfg");
  const cfgFile = path.join(cfgDir, "obsidian-export.json");
  await mkdir(vault, { recursive: true });
  await mkdir(cfgDir, { recursive: true });

  for (const k of ENV_KEYS) delete process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OBSIDIAN_EXPORT_CONFIG = cfgFile;

  return {
    root,
    home,
    vault,
    cfgDir,
    cfgFile,
    fallbackLog: path.join(cfgDir, "obsidian-export.log"),
    env: process.env,
    resetEnv() {
      for (const k of ENV_KEYS) delete process.env[k];
      process.env.OBSIDIAN_EXPORT_CONFIG = cfgFile;
    },
    writeConfig: (obj) => writeFile(cfgFile, typeof obj === "string" ? obj : JSON.stringify(obj)),
    read: (file) => readFile(file, "utf-8").catch(() => ""),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function loadPlugin() {
  const mod = await import("../index.js");
  return { plugin: mod.default, T: mod.default.__test };
}

// Minimal OpenCode plugin context. `sessions` maps id -> { info, messages }.
export function fakeCtx({ options, sessions = {}, events, subscribe } = {}) {
  const added = [];
  const ctx = {
    options,
    added,
    tool: {
      transform: async (cb) => {
        cb({ add: (t) => added.push(t) });
        return { disposed: false, dispose() { this.disposed = true; } };
      },
    },
    event: {
      subscribe:
        subscribe ||
        function () {
          return (async function* () {
            for (const e of events || []) yield e;
          })();
        },
    },
    session: {
      async get({ sessionID }) {
        if (!sessions[sessionID]) throw new Error(`not found ${sessionID}`);
        return structuredClone(sessions[sessionID].info);
      },
      async context({ sessionID }) {
        if (!sessions[sessionID]) throw new Error(`no context ${sessionID}`);
        return structuredClone(sessions[sessionID].messages);
      },
    },
  };
  return ctx;
}

export const simpleSession = (id, title = "Hello") => ({
  info: { id, title, agent: "build", time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 }, location: { directory: "/nonexistent/proj" } },
  messages: [
    { type: "user", text: "hi there" },
    { type: "assistant", content: [{ type: "text", text: "hello back" }] },
  ],
});

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
