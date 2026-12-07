import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fakeCtx, loadPlugin, sandbox, simpleSession, sleep } from "./helpers.mjs";

const sb = await sandbox("obsidian-export-lifecycle");
const { plugin, T } = await loadPlugin();

const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
const notes = async (dir) => (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".md"));

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await sleep(15);
  }
}

beforeEach(async () => {
  await T.flushLog();
  sb.resetEnv();
  await sb.writeConfig({});
  await rm(sb.vault, { recursive: true, force: true });
  await mkdir(sb.vault, { recursive: true });
  T.setPluginOptions(undefined);
});
after(() => sb.cleanup());

const opts = () => ({ vaultPath: sb.vault, logSubdir: "Logs", projectFolders: false });
const done = (id, sid) => ({ id, type: "session.execution.succeeded", data: { sessionID: sid } });

test("tool export writes a note through entry options; cleanup disposes the tool and drops the options", async () => {
  const ctx = fakeCtx({ options: opts(), sessions: { ses_A: simpleSession("ses_A", "Alpha") } });
  const cleanup = await plugin.setup(ctx);
  assert.equal(ctx.added.length, 1);
  assert.equal(ctx.added[0].name, "export_to_obsidian");
  const out = await ctx.added[0].execute({ sessionId: "ses_A", summary: "S" }, { sessionID: "ses_A" });
  assert.match(out.content, /^Exported session ses_A → /);
  assert.deepEqual((await notes(path.join(sb.vault, "Logs"))).length, 1);
  await cleanup();
  assert.equal(T.getConfig().vaultPath, undefined, "entry options are gone after cleanup");
});

test("an older instance's cleanup does not remove a newer instance's options", async () => {
  const first = await plugin.setup(fakeCtx({ options: opts() }));
  const second = await plugin.setup(fakeCtx({ options: { ...opts(), logSubdir: "Second" } }));
  await first();
  assert.equal(T.getConfig().logSubdir, "Second");
  await second();
  assert.equal(T.getConfig().vaultPath, undefined);
});

test("auto export: written once per event id, other events and malformed events are ignored", async () => {
  const ctx = fakeCtx({
    options: opts(),
    sessions: { ses_E: simpleSession("ses_E", "Events"), ses_F: simpleSession("ses_F", "Other") },
    events: [
      null,
      {},
      { id: "e-bad", type: "session.execution.succeeded" }, // no session id
      { id: "e-other", type: "session.execution.failed", data: { sessionID: "ses_F" } },
      done("e-1", "ses_E"),
      done("e-1", "ses_E"),
    ],
  });
  const cleanup = await plugin.setup(ctx);
  const dir = path.join(sb.vault, "Logs");
  await waitFor(async () => (await notes(dir)).length === 1);
  await T.enqueueWrite(async () => {});
  assert.deepEqual((await notes(dir)).map((n) => n.includes("Events")), [true], "only the succeeded session was exported");
  await cleanup();
});

test("a failing export is logged, never thrown, and the loop keeps going", async () => {
  const ctx = fakeCtx({ options: opts(), sessions: {}, events: [done("e-miss", "ses_MISSING")] });
  const cleanup = await plugin.setup(ctx);
  await waitFor(async () => /auto export failed for ses_MISSING/.test(await sb.read(sb.fallbackLog)));
  await cleanup();
});

// ─── hot reload: nothing may outlive cleanup ────────────────────────────

test("cleanup during the restart backoff clears the timer, ends the loop and stops resubscribing", async () => {
  let calls = 0;
  const signals = [];
  const before = timers();
  const ctx = fakeCtx({
    options: opts(),
    subscribe({ signal }) {
      calls++;
      signals.push(signal);
      throw new Error("stream down");
    },
  });
  const cleanup = await plugin.setup(ctx);
  await waitFor(() => calls === 1);
  await sleep(30); // the loop is now sleeping its 1 s backoff
  assert.ok(timers() > before, "backoff timer is pending");

  const t0 = Date.now();
  await cleanup();
  assert.ok(Date.now() - t0 < 500, "cleanup does not wait out the backoff");
  assert.ok(signals[0].aborted);
  assert.equal(timers(), before, "no timer left behind");
  await sleep(1300);
  assert.equal(calls, 1, "no resubscribe after cleanup");
});

test("a subscription that ignores the abort signal cannot hang cleanup or leak a timer", async () => {
  const before = timers();
  const ctx = fakeCtx({
    options: opts(),
    subscribe() {
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    },
  });
  const cleanup = await plugin.setup(ctx);
  const t0 = Date.now();
  await cleanup();
  assert.ok(Date.now() - t0 < 2500);
  assert.equal(timers(), before);
});

test("five setup/cleanup cycles (hot reload) leave no timers, aborted signals everywhere, tool disposed", async () => {
  const before = timers();
  const signals = [];
  const regs = [];
  for (let i = 0; i < 5; i++) {
    const ctx = fakeCtx({
      options: opts(),
      subscribe({ signal }) {
        signals.push(signal);
        throw new Error("down");
      },
    });
    const origTransform = ctx.tool.transform;
    ctx.tool.transform = async (cb) => {
      const reg = await origTransform(cb);
      regs.push(reg);
      return reg;
    };
    const cleanup = await plugin.setup(ctx);
    await sleep(20);
    await cleanup();
    await cleanup(); // calling it twice is harmless
  }
  assert.equal(signals.length, 5);
  assert.ok(signals.every((s) => s.aborted));
  assert.ok(regs.every((r) => r.disposed));
  assert.equal(timers(), before);
});

test("events arriving after cleanup are not exported", async () => {
  let push;
  const ctx = fakeCtx({
    options: opts(),
    sessions: { ses_L: simpleSession("ses_L", "Late") },
    subscribe({ signal }) {
      return (async function* () {
        const queue = [];
        push = (e) => queue.push(e);
        while (!signal.aborted) {
          if (queue.length) yield queue.shift();
          else await sleep(5);
        }
      })();
    },
  });
  const cleanup = await plugin.setup(ctx);
  await cleanup();
  push(done("e-late", "ses_L"));
  await sleep(100);
  await T.enqueueWrite(async () => {});
  assert.equal((await notes(path.join(sb.vault, "Logs"))).length, 0);
});

// ─── hooks never throw ──────────────────────────────────────────────────

test("setup and cleanup never throw, whatever the context looks like", async () => {
  for (const ctx of [undefined, null, {}, { options: { vaultPath: 5 } }, { tool: { transform: () => { throw new Error("boom"); } } }, { event: { subscribe: () => { throw new Error("boom"); } } }]) {
    const cleanup = await plugin.setup(ctx);
    assert.equal(typeof cleanup, "function");
    await cleanup();
  }
});

test("tool execute always returns a message", async () => {
  sb.env.OBSIDIAN_VAULT_PATH = sb.vault;
  const ctx = fakeCtx({ sessions: {} });
  const cleanup = await plugin.setup(ctx);
  const run = (input, context) => ctx.added[0].execute(input, context);
  assert.match((await run({ sessionId: "ses_NOPE" }, {})).content, /^Export failed for ses_NOPE/);
  assert.match((await run(undefined, undefined)).content, /No session id available/);
  assert.match((await run(null, null)).content, /No session id available/);
  await cleanup();
});
