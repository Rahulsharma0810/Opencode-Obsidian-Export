# Changelog

## 2.0.0

**Breaking: requires OpenCode >= 2.4 (V2 plugin API). Not compatible with OpenCode 1.x; stay on 1.0.0 there.**

- Ported to the V2 plugin API: default export `{ id, setup(ctx) }`, tool registered through `ctx.tool.transform`, no `@opencode-ai/plugin` import.
- Auto export now runs on `session.execution.succeeded` (V2 has no `session.idle`) through `ctx.event.subscribe`. Failed and interrupted runs are not exported.
- Sessions are read with `ctx.session.get` / `ctx.session.context` instead of shelling out to `opencode export`. The `jsonrepair` dependency is gone; the package has no dependencies.
- New tool `export_to_obsidian` (optional agent-written `summary`, `transcript`, `filename`, `sessionId`). Summary and transcript notes for one session coexist.
- New `OPENCODE_FILENAME_FORMAT` env var (tokens `{date} {hostname} {title} {sessionId}`).
- Notes now start with an "Agent Context" block (goal, highlights, files touched, tools used, diff stat, tokens, cost) and YAML front matter.
- Config is the `plugins` array in `opencode.json` (V1 used `plugin`).
- Known limit: after a compaction only the messages since the last compaction are available through `ctx.session.context`, so later exports of a compacted session contain only that part.

## 1.0.0

- Initial npm release for OpenCode 1.x.
