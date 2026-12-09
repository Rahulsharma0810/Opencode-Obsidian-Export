// A log folder written by more than one machine: index merge on save, and
// recovery of a note whose index entry is missing. Temp vault only.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { loadPlugin, sandbox } from "./helpers.mjs";

const sb = await sandbox("obsidian-export-shared");
sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
sb.env.OPENCODE_LOG_SUBDIR = "Logs";
sb.env.OPENCODE_PROJECT_FOLDERS = "0";
const { T } = await loadPlugin();
const logDir = path.join(sb.vault, "Logs");
const indexFile = path.join(logDir, ".session-index.json");
const treeFile = path.join(logDir, ".tree-index.json");
after(() => sb.cleanup());

const sessions = new Map();
let clock = Date.UTC(2026, 11, 9, 10);
const mk = (id, title, extra = {}) =>
  sessions.set(id, {
    info: { id, title, agent: "lead", time: { created: (clock += 60_000), updated: clock }, location: { directory: "/nonexistent/x" }, ...extra },
    messages: [{ type: "user", text: `prompt ${id}` }, { type: "assistant", content: [{ type: "text", text: `answer ${id}` }] }],
  });
const ctx = {
  session: {
    async get({ sessionID }) {
      if (!sessions.has(sessionID)) throw new Error("not found");
      return structuredClone(sessions.get(sessionID).info);
    },
    async context({ sessionID }) {
      return structuredClone(sessions.get(sessionID).messages);
    },
  },
};
const exp = (id, opts) => T.enqueueWrite(() => T.writeSessionNote(ctx, id, T.getConfig(), opts));
const json = async (f) => JSON.parse(await readFile(f, "utf-8"));
const md = async () => (await readdir(logDir, { recursive: true })).filter((f) => f.endsWith(".md")).sort();

beforeEach(async () => {
  await T.flushLog();
  await rm(logDir, { recursive: true, force: true });
  await mkdir(logDir, { recursive: true });
  sessions.clear();
});

test("another machine's index entries written after our load survive our save", async () => {
  mk("ses_A", "Alpha");
  await exp("ses_A");
  // The other machine adds its entry while this export is between load and save:
  // simulate by wrapping the title lookup, i.e. writing the file during the export.
  mk("ses_B", "Beta");
  const original = ctx.session.get;
  let injected = false;
  ctx.session.get = async (a) => {
    if (!injected && a.sessionID === "ses_B") {
      injected = true;
      const cur = await json(indexFile);
      cur["ses_OTHER::Transcript"] = "Mini - Other Transcript.md";
      await writeFile(indexFile, JSON.stringify(cur));
      await writeFile(treeFile, JSON.stringify({ ses_KID: "ses_OTHER" }));
    }
    return original(a);
  };
  try {
    await exp("ses_B");
  } finally {
    ctx.session.get = original;
  }
  const idx = await json(indexFile);
  assert.ok(idx["ses_OTHER::Transcript"], "the other machine's entry was not overwritten");
  assert.ok(idx["ses_A::Transcript"] && idx["ses_B::Transcript"], "this machine's entries are there");
  assert.deepEqual(await json(treeFile), { ses_KID: "ses_OTHER" }, "an untouched tree index is left as it was");
});

test("child export merges tree-index entries with another machine's", async () => {
  mk("ses_R", "Root");
  await exp("ses_R");
  await writeFile(treeFile, JSON.stringify({ ses_KID: "ses_OTHER" }));
  mk("ses_C", "Child", { parentID: "ses_R" });
  await exp("ses_C");
  assert.deepEqual(await json(treeFile), { ses_KID: "ses_OTHER", ses_C: "ses_R" });
});

test("a missing index entry is recovered from the note: same file updated, no duplicate", async () => {
  mk("ses_A", "Alpha");
  const first = await exp("ses_A");
  await writeFile(indexFile, "{}"); // entry lost
  const again = await exp("ses_A");
  assert.equal(again, first);
  assert.equal((await md()).length, 1, (await md()).join(", "));
  assert.equal((await json(indexFile))["ses_A::Transcript"], path.basename(first));
  assert.match(await readFile(path.join(logDir, ".plugin.log"), "utf-8"), /adopted existing note .* for ses_A/);
});

test("recovery finds a note in a project folder and keeps it there; a title change renames inside it", async () => {
  mk("ses_A", "Alpha");
  const first = await exp("ses_A");
  const sub = path.join(logDir, "repoX");
  await mkdir(sub);
  const moved = path.join(sub, path.basename(first));
  await writeFile(moved, await readFile(first, "utf-8"));
  await rm(first);
  await writeFile(indexFile, "{}");
  sessions.get("ses_A").info.title = "Alpha renamed";
  const p = await exp("ses_A");
  assert.equal(path.dirname(path.relative(logDir, p)), "repoX");
  assert.deepEqual((await md()).map((f) => path.dirname(f)), ["repoX"], "one note, still in its folder");
  assert.equal((await json(indexFile))["ses_A::Transcript"], `repoX/${path.basename(p)}`);
});

test("recovery ignores Summary notes, _merged, dot folders and other sessions' notes", async () => {
  mk("ses_A", "Alpha");
  const head = (id) => `---\nsession_id: ${id}\n---\n\nold\n`;
  await mkdir(path.join(logDir, "_merged"));
  await mkdir(path.join(logDir, ".hidden"));
  await writeFile(path.join(logDir, "_merged", "flat Transcript.md"), head("ses_A"));
  await writeFile(path.join(logDir, ".hidden", "x Transcript.md"), head("ses_A"));
  await writeFile(path.join(logDir, "h - Alpha Summary.md"), head("ses_A"));
  await writeFile(path.join(logDir, "h - Other Transcript.md"), head("ses_OTHER"));
  const p = await exp("ses_A");
  assert.ok(/Transcript\.md$/.test(p) && !p.includes("_merged"), p);
  assert.equal(await readFile(path.join(logDir, "_merged", "flat Transcript.md"), "utf-8"), head("ses_A"), "_merged untouched");
  assert.equal(await readFile(path.join(logDir, "h - Other Transcript.md"), "utf-8"), head("ses_OTHER"));
  assert.match(await readFile(p, "utf-8"), /session_id: ses_A/);
  assert.equal(await readFile(path.join(logDir, "h - Alpha Summary.md"), "utf-8"), head("ses_A"), "summary note untouched");
});

test("a child export with a lost index entry finds its root's note", async () => {
  mk("ses_R", "Root");
  const first = await exp("ses_R");
  await writeFile(indexFile, "{}");
  await writeFile(treeFile, JSON.stringify({}));
  mk("ses_C", "Child", { parentID: "ses_R" });
  const p = await exp("ses_C");
  assert.equal(p, first);
  assert.equal((await md()).length, 1);
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes("<!-- session:ses_C begin kind=subagent -->") && s.includes("<!-- session:ses_R begin kind=root -->"));
});

test("no index entry and no note: a normal new note, and the index file is created", async () => {
  mk("ses_N", "Brand new");
  const p = await exp("ses_N");
  assert.equal((await md()).length, 1);
  assert.equal((await json(indexFile))["ses_N::Transcript"], path.basename(p));
});
