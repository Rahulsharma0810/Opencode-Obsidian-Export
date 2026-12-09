# Changelog

Entries marked *(reconstructed)* were written after the fact from the code of the successive versions. Those versions were never tagged or released one by one, so the exact split of features across 2.1.0 to 2.4.1 is best effort. 2.0.0, 2.5.0 and later are first-hand.

## 2.7.0

For a log folder written by more than one machine.

- **Index merge on save.** `.session-index.json` and `.tree-index.json` were loaded at the start of an export and written back whole, so a machine could overwrite entries another machine had added meanwhile. A save now re-reads the file and applies only the entries this export added or changed. A write landing between the re-read and the rename can still be lost (not atomic).
- **Recovery of a missing index entry.** A root session with no index entry used to get a new note (or a duplicate). It is now looked up by `session_id` in the notes' front matter and its note is updated in place, in whatever folder it sits (dot folders, `_merged` and `... Summary.md` are skipped; a log line records the adoption). Runs only for a root with no entry; reads the first 4 KB of each note.
- Not added: a host-folder option. `logSubdir` with a hostname in it (for example `_Shared_Systems/Opencode/<hostname>`) already gives a machine its own indexes and log.

## 2.6.1

- Re-release of 2.6.0 with identical behaviour: the npm registry slot for 2.6.0 is stuck (E409 "Cannot publish over previously staged version", see npm/cli#9889). Use 2.6.1; 2.6.0 exists only as the git tag.

## 2.6.0

- The local config file is also looked for in `$OPENCODE_CONFIG_DIR/obsidian-export.json` and `$XDG_CONFIG_HOME/opencode/obsidian-export.json`, for a server whose home is not where its config lives (a container whose config directory is set through the environment). Order: `OBSIDIAN_EXPORT_CONFIG` (exact file, always wins), then the first of `~/.config/opencode/obsidian-export.json`, the `OPENCODE_CONFIG_DIR` one, the `XDG_CONFIG_HOME` one that exists; when none exists the `~/.config/opencode` path is the (absent) default. A machine that uses the default location behaves exactly as before.
- The "no vault configured" message (log and tool answer) now lists every place the file can live.

## 2.5.1

- Published to npm as `@rahulsharma0810/opencode-obsidian-export` (the unscoped name belongs to the upstream 1.x package). `publishConfig.access` is `public`.
- Every log line now carries the host name (`[ts] [host] message`). A synced vault's `.plugin.log` is appended to by every machine, and lines could not be told apart.
- Notes get `exported_by: "opencode-obsidian-export <version>"` in the front matter (refreshed on every write), so the writing version can be read off a note.
- Tests: automatic export with an absent vault (logged as an error in the fallback log, vault not created, nothing thrown) and recovery once the vault exists, host tag, version stamp. No behaviour change otherwise.

## 2.5.0

Production contract for configuration, logging and shutdown. Notes written by 2.4.x stay valid; no migration.

**Behaviour changes**

- **The vault folder must already exist** and be writable. Before, the plugin created `vaultPath` (and any missing parents) on the first export, so a mistyped path left a stray folder behind. Now nothing is written and the problem is logged.
- A relative `vaultPath`, a `logSubdir` that is absolute or contains `..`, and a `filenameFormat` with a path separator or an unknown `{token}` are rejected (see below). `"~user/..."` is rejected; `~` and `~/...` work as before.
- File names never contain path separators: `/` and `\` in a format or in the tool's `filename` argument become `-`, so a note cannot be written outside its folder.
- Plugin log lines and the config reload note go to the log of the vault that was configured *when the line was logged*, not whichever is configured when it is written.

**Added**

- The local config file (`~/.config/opencode/obsidian-export.json`, or `OBSIDIAN_EXPORT_CONFIG`) is now a documented, first-class layer. Precedence: entry options > local file > environment > defaults, per key.
- Validation on load: wrong types, bad values, unknown keys and malformed JSON are ignored (per key, or per file for broken JSON), logged as one `ERROR config: ...` line, and never throw. Blank strings and `null` mean "not set".
- The local file is re-read when its mtime or size changes (no restart, no watcher); a `config reloaded:` line records it.
- One redacted startup line: `vaultPath`, `logSubdir`, `filenameFormat`, `projectFolders` and the layer each came from (home shown as `~`, no labels).
- Fallback log `obsidian-export.log` next to the local config file. Errors (missing, unwritable or unconfigured vault; failed exports; event stream failures) are always written there too, so they are readable when `<vault>/<logSubdir>/.plugin.log` cannot exist. Repeated identical errors are logged once per 10 minutes.
- The tool returns a clear message when no vault is configured or the vault is unusable.
- Test suite (`node --test`, temp dirs only) and a GitHub Actions workflow; MIT `LICENSE`.

**Fixed**

- Hot reload is safe: the cleanup returned by `setup` now cancels the event-stream restart backoff timer and waits for the loop to end (it used to leave a timer of up to 60 s), disposes the tool, and drops its own entry options without touching a newer instance's.
- Every hook catches its own errors; `setup` and the cleanup never throw.
- The log file location is no longer cached for the life of the process, so a config change moves logging with it.

**Other**

- `engines.node` is now `>=20` (CI covers 20 and 22).

## 2.4.1 (reconstructed)

- Local config file layer: `~/.config/opencode/obsidian-export.json`, or the path in `OBSIDIAN_EXPORT_CONFIG`, between entry options and environment variables. A loose plugin file gets no entry options, and a service started by launchd or OpenChamber does not inherit the shell's `OBSIDIAN_VAULT_PATH`. (Shipped as a patch on 2.4.0; not documented until 2.5.0.)

## 2.4.0 (reconstructed)

- Plugin options: the `options` of the plugin's entry in `opencode.json` override environment variables. Keys: `vaultPath`, `logSubdir`, `userName`, `assistantName`, `sessionPrefix`, `filenameFormat`, `projectFolders`. A leading `~` is expanded.
- `OPENCODE_PROJECT_FOLDERS` / `projectFolders` switch for the project folder layout.

## 2.3.0 (reconstructed)

- Project folders: new notes go to `<logSubdir>/<project>/`, where the project is the git repository of the session's directory (a linked worktree maps to its main repository, a non-git directory to its own name, no directory to `_unsorted`). Existing notes never move. Front matter gains `project`.
- Speaker labels: root user turns are the person; in a child session the "user" turn is labelled as the parent agent's prompt; assistant turns show their agent and model (model on the first turn and whenever it changes).
- Workflow run table: a session with two or more workflow agents gets a one-row-per-agent overview (task, agent, model, tokens, session id), rebuilt from the blocks on every write.

## 2.2.0 (reconstructed)

- One note per root session. Subagent, OpenChamber operator-child and workflow-agent sessions are nested blocks inside the root's note, delimited by `<!-- session:<id> begin kind=... -->` / `<!-- session:<id> end -->`. A finished turn rewrites only its own block; siblings and children are preserved, creation order is kept, and headings are demoted so the note's outline mirrors the session tree. Parents come from `Session.parentID` or `metadata.openchamber.parentID`.
- Atomic writes (temp file + rename), `.tree-index.json` (child to parent) for children whose parent is no longer readable, 2 MB cap per block with a truncation line, collision-safe file names, repair of unterminated blocks, marker-like text in messages defused. Workflow-agent blocks are compact (prompt and final answer).
- Summary-only exports (`transcript: false`) stay standalone per-session notes.

## 2.1.0 (reconstructed)

- Rewritten onto the documented OpenCode V2 plugin context: `ctx.tool.transform`, `ctx.event.subscribe` (`session.execution.succeeded`), `ctx.session.get` / `ctx.session.context`.
- One write queue and one set of seen event ids shared by all plugin instances in a process, so concurrent exports cannot lose index updates and an event is handled once.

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
