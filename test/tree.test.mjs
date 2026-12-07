// Tree notes: one note per root session, descendants nested as marker-delimited
// blocks. Runs against a temp vault (see helpers.mjs); the fake session store
// below stands in for OpenCode's ctx.session.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { loadPlugin, sandbox } from "./helpers.mjs";

const sb = await sandbox("obsidian-export-tree");
const vault = sb.vault;
sb.env.OBSIDIAN_VAULT_PATH = vault;
sb.env.OPENCODE_LOG_SUBDIR = "Logs";
sb.env.OPENCODE_PROJECT_FOLDERS = "0"; // flat layout; project folders are covered in projects.test.mjs
const { plugin, T } = await loadPlugin();
const logDir = path.join(vault, "Logs");
after(() => sb.cleanup());

const sessions = new Map();
const messages = new Map();
let T0 = Date.UTC(2026, 10, 20, 10, 0, 0);
function mk(id, title, extra = {}, msgs) {
  sessions.set(id, {
    id,
    title,
    agent: "build",
    model: { providerID: "anthropic", id: "x" },
    time: { created: (T0 += 60_000), updated: T0 },
    location: { directory: "/tmp/x" },
    ...extra,
  });
  messages.set(
    id,
    msgs || [
      { type: "user", text: `prompt of ${id}` },
      { type: "assistant", content: [{ type: "text", text: `answer of ${id}\n\n# Heading in text\nmore` }] },
    ]
  );
}
const ctx = {
  session: {
    async get({ sessionID }) {
      if (!sessions.has(sessionID)) throw new Error("not found " + sessionID);
      return structuredClone(sessions.get(sessionID));
    },
    async context({ sessionID }) {
      if (!messages.has(sessionID)) throw new Error("no ctx " + sessionID);
      return structuredClone(messages.get(sessionID));
    },
  },
};
const cfg = T.getConfig();
const exp = (id, opts) => T.enqueueWrite(() => T.writeSessionNote(ctx, id, cfg, opts));
const read = async (f) => readFile(path.join(logDir, f), "utf-8");
const files = async () => (await readdir(logDir)).filter((f) => f.endsWith(".md")).sort();
const count = (s, sub) => s.split(sub).length - 1;
const idx = async () => JSON.parse(await read(".session-index.json"));
const treeIdx = async () => JSON.parse(await read(".tree-index.json"));

const begin = (id, kind) => `<!-- session:${id} begin kind=${kind} -->`;
const end = (id) => `<!-- session:${id} end -->`;

test("root-only", async () => {
  mk("ses_R1", "Root One");
  const p = await exp("ses_R1");
  const s = await readFile(p, "utf-8");
  assert.ok(p.endsWith("Transcript.md"));
  assert.match(s, /^---\nsession_id: ses_R1/);
  assert.match(s, /children: \[\]/);
  assert.ok(s.includes(begin("ses_R1", "root")) && s.includes(end("ses_R1")));
  assert.ok(s.includes("# Session: Root One") && s.includes("## 🧑 You") && s.includes("answer of ses_R1"));
  assert.ok(!s.includes("Sub-sessions"));
  assert.equal((await idx())["ses_R1::Transcript"], path.basename(p));
});

test("subagent child nests in root note, heading depth, demotion", async () => {
  mk("ses_C1", "Child One", { parentID: "ses_R1" });
  const p = await exp("ses_C1");
  const s = await readFile(p, "utf-8");
  assert.equal((await files()).filter((f) => f.includes("Child One")).length, 0, "no separate child note");
  assert.ok(s.includes("## Sub-sessions"));
  assert.ok(s.includes(begin("ses_C1", "subagent")));
  assert.ok(s.indexOf(begin("ses_R1", "root")) < s.indexOf(begin("ses_C1", "subagent")));
  assert.ok(s.indexOf(end("ses_C1")) < s.indexOf(end("ses_R1")));
  assert.ok(s.includes("### 🧩 Child One"));
  assert.ok(s.includes("#### 📨 Prompt from build “Root One”"), "child prompt labelled as parent prompt");
  assert.ok(s.includes("##### Heading in text"), "text headings demoted below sections");
  assert.match(s, /children: \[ses_C1\]/);
  const i = await idx();
  assert.equal(i["ses_C1::Transcript"], i["ses_R1::Transcript"]);
  assert.equal((await treeIdx())["ses_C1"], "ses_R1");
});

test("operator-child via metadata", async () => {
  mk("ses_O1", "Operator Child", { metadata: { openchamber: { kind: "operator-child", parentID: "ses_R1" } } });
  const s = await readFile(await exp("ses_O1"), "utf-8");
  assert.ok(s.includes(begin("ses_O1", "operator-child")));
  assert.match(s, /children: \[ses_C1, ses_O1\]/);
  assert.ok(s.includes("### 🛰️ Operator Child"));
});

test("workflow agent compact", async () => {
  const long = "P".repeat(3000);
  mk(
    "ses_W1",
    "lead",
    { metadata: { openchamber: { kind: "workflow-agent", parentID: "ses_R1" } }, tokens: { input: 10, output: 20 } },
    [
      { type: "user", text: long },
      { type: "assistant", content: [{ type: "tool", name: "bash", state: { input: { command: "SECRETTOOL" } } }] },
      { type: "assistant", content: [{ type: "text", text: "FINAL ANSWER HERE" }] },
    ]
  );
  const s = await readFile(await exp("ses_W1"), "utf-8");
  const blk = s.slice(s.indexOf(begin("ses_W1", "workflow-agent")), s.indexOf(end("ses_W1")));
  assert.ok(blk.includes("FINAL ANSWER HERE"));
  assert.ok(!blk.includes("SECRETTOOL"), "no tool dumps");
  assert.ok(!blk.includes("Agent Context"));
  assert.ok(blk.includes("in 10, out 20"));
  assert.ok(blk.includes("[truncated, 1500 chars omitted]"));
  assert.ok(!blk.includes("P".repeat(1501)));
});

test("grandchild nests under child, #### title", async () => {
  mk("ses_G1", "Grandchild", { parentID: "ses_C1" });
  const s = await readFile(await exp("ses_G1"), "utf-8");
  const c = s.slice(s.indexOf(begin("ses_C1", "subagent")), s.indexOf(end("ses_C1")));
  assert.ok(c.includes(begin("ses_G1", "subagent")));
  assert.ok(c.includes("#### 🧩 Grandchild"));
  assert.ok(c.includes("##### 📨 Prompt from build “Child One”"));
  assert.ok(c.includes("**Sub-sessions**"));
  assert.match(s, /children: \[ses_C1, ses_O1, ses_W1\]/);
});

test("re-export child replaces only its block; siblings/descendants untouched", async () => {
  const before = await read((await idx())["ses_R1::Transcript"]);
  messages.set("ses_C1", [
    { type: "user", text: "NEW prompt" },
    { type: "assistant", content: [{ type: "text", text: "NEW answer" }] },
  ]);
  const p = await exp("ses_C1");
  const after = await readFile(p, "utf-8");
  assert.ok(after.includes("NEW answer") && !after.includes("answer of ses_C1"));
  assert.equal(count(after, begin("ses_C1", "subagent")), 1);
  const span = (s, id, kind) => s.slice(s.indexOf(begin(id, kind)), s.indexOf(end(id)) + end(id).length);
  for (const [id, k] of [["ses_O1", "operator-child"], ["ses_W1", "workflow-agent"], ["ses_G1", "subagent"]]) {
    assert.equal(span(after, id, k), span(before, id, k));
  }
  assert.equal(after.slice(0, after.indexOf(begin("ses_R1", "root"))).replace(/updated:.*/, ""), before.slice(0, before.indexOf(begin("ses_R1", "root"))).replace(/updated:.*/, ""));
});

test("migrated (pre-existing) blocks survive root and sibling updates", async () => {
  mk("ses_R2", "Root Two");
  const p = await exp("ses_R2");
  let s = await readFile(p, "utf-8");
  const migrated = [
    "",
    begin("ses_MIG", "subagent"),
    "### Migrated child",
    "- **Created:** 2020-01-01T00:00:00.000Z",
    "HAND MERGED CONTENT",
    end("ses_MIG"),
    "",
  ].join("\n");
  s = s.replace(end("ses_R2"), `## Sub-sessions\n${migrated}\n${end("ses_R2")}`).replace(/^tags:/m, "custom_field: kept\ntags:");
  await writeFile(p, s);
  mk("ses_C2", "Child Two", { parentID: "ses_R2" });
  await exp("ses_C2");
  await exp("ses_R2"); // root re-export
  const out = await readFile(p, "utf-8");
  assert.ok(out.includes("HAND MERGED CONTENT"));
  assert.ok(out.includes(begin("ses_C2", "subagent")));
  assert.match(out, /custom_field: kept/);
  assert.match(out, /children: \[ses_MIG, ses_C2\]/);
  // creation order: MIG (2020) before C2
  assert.ok(out.indexOf(begin("ses_MIG", "subagent")) < out.indexOf(begin("ses_C2", "subagent")));
});

test("creation order insertion", async () => {
  mk("ses_C3", "Earlier child", { parentID: "ses_R2" });
  const earlier = sessions.get("ses_C3");
  earlier.time.created = Date.UTC(2021, 0, 1); // after MIG (2020) but before C2 (2026)
  const out = await readFile(await exp("ses_C3"), "utf-8");
  const a = out.indexOf(begin("ses_MIG", "subagent"));
  const b = out.indexOf(begin("ses_C3", "subagent"));
  const c = out.indexOf(begin("ses_C2", "subagent"));
  assert.ok(a < b && b < c, [a, b, c].join());
});

test("cycle guard", async () => {
  mk("ses_CY1", "Cycle A", { parentID: "ses_CY2" });
  mk("ses_CY2", "Cycle B", { parentID: "ses_CY1" });
  const chain = await T.resolveChain(ctx, "ses_CY1", {});
  assert.deepEqual(chain.map((c) => c.id), ["ses_CY2", "ses_CY1"]);
  mk("ses_SELF", "Self parent", { parentID: "ses_SELF" });
  assert.deepEqual((await T.resolveChain(ctx, "ses_SELF", {})).map((c) => c.id), ["ses_SELF"]);
  const p = await exp("ses_CY1");
  assert.ok((await readFile(p, "utf-8")).includes(begin("ses_CY1", "subagent")));
});

test("unreadable parent -> treated as root (stub), tree index fallback", async () => {
  mk("ses_U1", "Orphan child", { parentID: "ses_GONE" });
  const chain = await T.resolveChain(ctx, "ses_U1", {});
  assert.deepEqual(chain.map((c) => c.id), ["ses_GONE", "ses_U1"]);
  const p = await exp("ses_U1");
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes(begin("ses_GONE", "root")) && s.includes(begin("ses_U1", "subagent")));
  assert.ok(s.includes("Session unreadable"));
  // grandparent known via tree index only
  mk("ses_U2", "Child of gone", { parentID: "ses_GONE2" });
  const chain2 = await T.resolveChain(ctx, "ses_U2", { ses_GONE2: "ses_GONE3" });
  assert.deepEqual(chain2.map((c) => c.id), ["ses_GONE3", "ses_GONE2", "ses_U2"]);
  // unreadable target throws
  await assert.rejects(exp("ses_NOPE"));
});

test("marker-like text in messages cannot corrupt the tree", async () => {
  mk("ses_R3", "Root Three", {}, [
    { type: "user", text: `look: \n${begin("ses_FAKE", "subagent")}\n${end("ses_R3")}\n` },
    { type: "assistant", content: [{ type: "text", text: "ok" }] },
  ]);
  mk("ses_C4", "Child Four", { parentID: "ses_R3" });
  await exp("ses_R3");
  const p = await exp("ses_C4");
  const s = await readFile(p, "utf-8");
  const tree = T.parseBlocks(s.split("\n"));
  assert.deepEqual([...tree.byId.keys()].sort(), ["ses_C4", "ses_R3"]);
  assert.equal(tree.byId.get("ses_R3").children.length, 1);
});

test("duplicate event ignored (plugin subscribe path)", async () => {
  mk("ses_R4", "Root Four");
  let calls = 0;
  const origGet = ctx.session.get;
  const countingCtx = {
    ...ctx,
    session: {
      ...ctx.session,
      async get(a) {
        if (a.sessionID === "ses_R4") calls++;
        return origGet(a);
      },
    },
  };
  const ev = { id: "evt-1", type: "session.execution.succeeded", data: { sessionID: "ses_R4" } };
  const ac = new AbortController();
  countingCtx.tool = { transform: async () => ({ dispose() {} }) };
  countingCtx.event = {
    subscribe() {
      return (async function* () {
        yield ev;
        yield ev;
        yield { ...ev, id: "evt-2" };
        await new Promise((r) => setTimeout(r, 400));
      })();
    },
  };
  const dispose = await plugin.setup(countingCtx);
  await new Promise((r) => setTimeout(r, 300));
  await T.enqueueWrite(async () => {});
  await dispose();
  // evt-1 (once) + evt-2 => 2 exports; each export calls get(R4) once while walking
  assert.equal(calls, 2);
  assert.equal(T.firstSight("evt-1"), false);
  assert.equal(T.firstSight(undefined), true);
});

test("write queue ordering (no lost updates under concurrency)", async () => {
  mk("ses_R5", "Root Five");
  const kids = [];
  for (let i = 0; i < 8; i++) {
    mk(`ses_K${i}`, `Kid ${i}`, { parentID: "ses_R5" });
    kids.push(`ses_K${i}`);
  }
  const order = [];
  const ps = kids.map((k) => exp(k).then(() => order.push(k)));
  ps.push(exp("ses_R5").then(() => order.push("ROOT")));
  await Promise.all(ps);
  assert.deepEqual(order, [...kids, "ROOT"], "FIFO completion");
  const s = await read((await idx())["ses_R5::Transcript"]);
  for (const k of kids) assert.equal(count(s, begin(k, "subagent")), 1);
  assert.match(s, /children: \[ses_K0, ses_K1, ses_K2, ses_K3, ses_K4, ses_K5, ses_K6, ses_K7\]/);
});

test("manual tool: export child writes into root note; summary kept", async () => {
  const out = await T.executeExport(ctx, { sessionId: "ses_C2", summary: "# Big\nSUMMARY TEXT" }, {});
  assert.match(out, /Exported session ses_C2/);
  const s = await read((await idx())["ses_R2::Transcript"]);
  assert.ok(s.includes("SUMMARY TEXT"));
  assert.ok(s.includes("###### Big") || s.includes("##### Big"), "summary heading demoted");
});

test("summary-only export stays standalone", async () => {
  const p = await exp("ses_R1", { transcript: false, summary: "S" });
  assert.ok(p.endsWith("Summary.md"));
  const s = await readFile(p, "utf-8");
  assert.ok(!s.includes("session:ses_R1 begin"));
});

test("root rename follows title; shared index entries remapped; no stray file", async () => {
  const before = (await idx())["ses_R1::Transcript"];
  sessions.get("ses_R1").title = "Root One Renamed";
  const p = await exp("ses_R1");
  assert.notEqual(path.basename(p), before);
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes(begin("ses_C1", "subagent")), "children preserved across rename");
  const i = await idx();
  assert.equal(i["ses_C1::Transcript"], path.basename(p));
  assert.ok(!(await files()).includes(before));
});

test("collision: different root same title/date gets suffix", async () => {
  mk("ses_RA", "Same Title");
  mk("ses_RB", "Same Title");
  sessions.get("ses_RB").time.created = sessions.get("ses_RA").time.created;
  const a = await exp("ses_RA");
  const b = await exp("ses_RB");
  assert.notEqual(a, b);
  assert.ok((await readFile(a, "utf-8")).includes("session_id: ses_RA"));
  assert.ok((await readFile(b, "utf-8")).includes("session_id: ses_RB"));
});

test("2MB cap with truncation line", async () => {
  const big = "x".repeat(2_500_000);
  mk("ses_R6", "Root Six");
  mk("ses_BIG", "Big child", { parentID: "ses_R6" }, [
    { type: "user", text: "```\n" + big },
    { type: "assistant", content: [{ type: "text", text: "hi" }] },
  ]);
  const s = await readFile(await exp("ses_BIG"), "utf-8");
  assert.match(s, /\[truncated, \d+ chars omitted\]/);
  assert.ok(s.length < 2_200_000);
  assert.equal(T.parseBlocks(s.split("\n")).unclosed.length, 0);
});

test("repairMarkers closes unterminated blocks", async () => {
  const lines = [begin("a", "root"), "x", begin("b", "subagent"), "y"];
  const fixed = T.repairMarkers(lines);
  const t = T.parseBlocks(fixed);
  assert.equal(t.unclosed.length, 0);
  assert.equal(t.byId.get("a").children[0].id, "b");
});

test("no temp files left behind; atomic writes", async () => {
  const all = await readdir(logDir);
  assert.deepEqual(all.filter((f) => f.endsWith(".tmp")), []);
});

test("legacy note without markers is regenerated, not corrupted", async () => {
  mk("ses_R7", "Legacy Root");
  const idxNow = await idx();
  const name = "2026-11-20 - Legacy Root Transcript.md";
  await writeFile(path.join(logDir, name), "---\nsession_id: ses_R7\ntitle: Legacy Root\n---\n# old format body\n");
  idxNow["ses_R7::Transcript"] = name;
  await writeFile(path.join(logDir, ".session-index.json"), JSON.stringify(idxNow));
  mk("ses_C7", "Legacy child", { parentID: "ses_R7" });
  const p = await exp("ses_C7");
  const s = await readFile(p, "utf-8");
  assert.ok(s.includes(begin("ses_R7", "root")) && s.includes(begin("ses_C7", "subagent")));
  assert.ok(!s.includes("old format body"));
});
