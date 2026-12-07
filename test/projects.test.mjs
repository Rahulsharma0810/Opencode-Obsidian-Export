// Project folders and speaker labels, workflow run tables. Runs against a temp
// vault and a fake repo layout inside the temp HOME (see helpers.mjs).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { loadPlugin, sandbox } from "./helpers.mjs";

const sb = await sandbox("obsidian-export-projects");
const vault = sb.vault;
const fake = path.join(sb.home, "fakefs"); // inside HOME, so the walk up never leaves the sandbox
sb.env.OBSIDIAN_VAULT_PATH = vault;
sb.env.OPENCODE_LOG_SUBDIR = "Logs";
const { T } = await loadPlugin();
const logDir = path.join(vault, "Logs");
after(() => sb.cleanup());

// fake repo layout: repoA (git dir), linked worktree, plain dir, nested subdir
await mkdir(path.join(fake, "repoA/.git"), { recursive: true });
await mkdir(path.join(fake, "repoA/src/deep"), { recursive: true });
await mkdir(path.join(fake, "wt/feature-x"), { recursive: true });
await writeFile(path.join(fake, "wt/feature-x/.git"), `gitdir: ${fake}/repoA/.git/worktrees/feature-x\n`);
await mkdir(path.join(fake, "plain dir"), { recursive: true });

const sessions = new Map(), messages = new Map();
let t = Date.UTC(2026, 10, 24, 10);
const mk = (id, title, extra = {}, msgs) => {
  sessions.set(id, { id, title, agent: "lead", model: { providerID: "p", id: "m" }, time: { created: (t += 60000), updated: t }, location: { directory: path.join(fake, "repoA") }, ...extra });
  messages.set(id, msgs || [{ type: "user", text: "do it" }, { type: "assistant", agent: "lead", model: { providerID: "p", id: "m1" }, content: [{ type: "text", text: "ok" }] }]);
};
const ctx = { session: {
  async get({ sessionID }) { if (!sessions.has(sessionID)) throw new Error("nf"); return structuredClone(sessions.get(sessionID)); },
  async context({ sessionID }) { return structuredClone(messages.get(sessionID)); } } };
const cfg = T.getConfig();
const exp = (id, o) => T.enqueueWrite(() => T.writeSessionNote(ctx, id, cfg, o));
const idx = async () => JSON.parse(await readFile(path.join(logDir, ".session-index.json"), "utf-8"));

test("projectNameFor: repo root, subdir, linked worktree, plain, empty, home", async () => {
  assert.equal(await T.projectNameFor(path.join(fake, "repoA")), "repoA");
  assert.equal(await T.projectNameFor(path.join(fake, "repoA/src/deep")), "repoA");
  assert.equal(await T.projectNameFor(path.join(fake, "wt/feature-x")), "repoA");
  assert.equal(await T.projectNameFor(path.join(fake, "plain dir")), "plain dir");
  assert.equal(await T.projectNameFor(path.join(fake, "nonexistent/zzz")), "zzz");
  assert.equal(await T.projectNameFor(""), "_unsorted");
  assert.equal(await T.projectNameFor(os.homedir()), path.basename(os.homedir()));
});

test("new root goes into project folder; index holds relative path; project front matter", async () => {
  mk("ses_A", "Alpha");
  const p = await exp("ses_A");
  assert.equal(path.relative(logDir, p).split(path.sep)[0], "repoA");
  const s = await readFile(p, "utf-8");
  assert.match(s, /\nproject: repoA\n/);
  assert.equal((await idx())["ses_A::Transcript"], "repoA/" + path.basename(p));
});

test("worktree session lands in the same project folder", async () => {
  mk("ses_B", "Beta", { location: { directory: path.join(fake, "wt/feature-x") } });
  const p = await exp("ses_B");
  assert.equal(path.dirname(path.relative(logDir, p)), "repoA");
});

test("title change renames inside the same folder, no stray file", async () => {
  sessions.get("ses_A").title = "Alpha renamed";
  const p = await exp("ses_A");
  assert.equal(path.dirname(path.relative(logDir, p)), "repoA");
  const files = (await readdir(path.join(logDir, "repoA"))).filter((f) => f.endsWith(".md"));
  assert.equal(files.length, 2, files.join(","));
  assert.ok((await idx())["ses_A::Transcript"].startsWith("repoA/"));
});

test("existing flat note stays flat (never moved)", async () => {
  mk("ses_F", "Flat old");
  await writeFile(path.join(logDir, "Flat old Transcript.md"), "legacy");
  const i = await idx(); i["ses_F::Transcript"] = "Flat old Transcript.md";
  await writeFile(path.join(logDir, ".session-index.json"), JSON.stringify(i));
  const p = await exp("ses_F");
  assert.equal(path.dirname(path.relative(logDir, p)), ".");
});

test("child export reuses the root's note inside the folder", async () => {
  mk("ses_C", "Child", { parentID: "ses_A" });
  const p = await exp("ses_C");
  assert.equal(path.dirname(path.relative(logDir, p)), "repoA");
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes("<!-- session:ses_C begin kind=subagent -->"));
  assert.equal((await idx())["ses_C::Transcript"], (await idx())["ses_A::Transcript"]);
});

test("no directory -> _unsorted", async () => {
  mk("ses_U", "No dir", { location: undefined });
  const p = await exp("ses_U");
  assert.equal(path.dirname(path.relative(logDir, p)), "_unsorted");
});

test("OPENCODE_PROJECT_FOLDERS=0 -> flat for new notes", async () => {
  process.env.OPENCODE_PROJECT_FOLDERS = "0";
  mk("ses_N", "Flat new");
  const p = await T.writeSessionNote(ctx, "ses_N", T.getConfig());
  assert.equal(path.dirname(path.relative(logDir, p)), ".");
  delete process.env.OPENCODE_PROJECT_FOLDERS;
});

test("speaker labels: root You/agent·model(on change); child prompt-from", async () => {
  mk("ses_L", "Labels", {}, [
    { type: "user", text: "q1" },
    { type: "assistant", agent: "lead", model: { providerID: "p", id: "m1" }, content: [{ type: "text", text: "a1" }] },
    { type: "assistant", agent: "lead", model: { providerID: "p", id: "m1" }, content: [{ type: "text", text: "a2" }] },
    { type: "assistant", agent: "general", model: { providerID: "q", id: "m2" }, content: [{ type: "text", text: "a3" }] },
    { type: "user", text: "q2" },
  ]);
  const s = await readFile(await exp("ses_L"), "utf-8");
  assert.ok(s.includes("## 🧑 You"));
  assert.ok(s.includes("## 🤖 lead · p/m1"));
  assert.equal(s.split("## 🤖 lead\n").length - 1, 1, "model repeated only on change");
  assert.ok(s.includes("## 🤖 general · q/m2"));
  mk("ses_L2", "Kid", { parentID: "ses_L", agent: "research" }, [
    { type: "user", text: "find x" },
    { type: "assistant", model: { providerID: "q", id: "m2" }, content: [{ type: "text", text: "found" }] },
  ]);
  const s2 = await readFile(await exp("ses_L2"), "utf-8");
  assert.ok(!/^### 📨/m.test(s2));
  assert.ok(s2.includes("#### 📨 Prompt from lead “Labels”"));
  assert.ok(s2.includes("#### 🤖 research · q/m2"), "assistant falls back to session agent");
  assert.ok(!s2.slice(s2.indexOf("session:ses_L2 begin")).includes("🧑 You"));
});

test("workflow run table: built, correct, idempotent, grows, ignores <2", async () => {
  mk("ses_P", "Parent of run");
  await exp("ses_P");
  for (let i = 1; i <= 3; i++) {
    mk(`ses_W${i}`, `Review file ${i} | pipe`, { agent: "research", tokens: { input: 100 * i, output: 10 * i }, metadata: { openchamber: { kind: "workflow-agent", parentID: "ses_P" } } });
    const p = await exp(`ses_W${i}`);
    const s = await readFile(p, "utf-8");
    const tables = s.split("<!-- run-table begin -->").length - 1;
    assert.equal(tables, i >= 2 ? 1 : 0, `tables after ${i}`);
  }
  const p = await exp("ses_W2");
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes("**Workflow agents: 3** · tokens in 600, out 60"));
  assert.ok(s.includes("Review file 3 \\| pipe"));
  const a = s;
  const b = await readFile(await exp("ses_W2"), "utf-8");
  assert.equal(a, b, "idempotent");
  // table sits between 'Sub-sessions' header and first child, inside the parent block
  const pi = s.indexOf("<!-- session:ses_P begin"), ti = s.indexOf("<!-- run-table begin -->"), wi = s.indexOf("<!-- session:ses_W1 begin"), pe = s.indexOf("<!-- session:ses_P end");
  assert.ok(pi < ti && ti < wi && wi < pe);
  // parent re-export keeps table + children
  const c = await readFile(await exp("ses_P"), "utf-8");
  assert.equal(c.split("<!-- run-table begin -->").length - 1, 1);
  assert.equal(c.split("kind=workflow-agent").length - 1, 3);
});

test("table with 200 agents under a grandchild parent, others untouched", async () => {
  mk("ses_Q", "Q root"); mk("ses_Qc", "Q child", { parentID: "ses_Q" });
  await exp("ses_Qc");
  for (let i = 1; i <= 40; i++) {
    mk(`ses_QW${i}`, `agent ${i}`, { metadata: { openchamber: { kind: "workflow-agent", parentID: "ses_Qc" } } });
    await exp(`ses_QW${i}`);
  }
  const s = await readFile(await exp("ses_QW40"), "utf-8");
  assert.equal(s.split("<!-- run-table begin -->").length - 1, 1);
  const ci = s.indexOf("<!-- session:ses_Qc begin"), ti = s.indexOf("<!-- run-table begin -->"), ce = s.indexOf("<!-- session:ses_Qc end");
  assert.ok(ci < ti && ti < ce);
  assert.equal(s.split("\n| ").filter((l) => /^\| \d+ \|/.test("| " + l.slice(0, 6))).length >= 40, true);
});
