# opencode-obsidian-export

Export your [OpenCode](https://opencode.ai) sessions to an Obsidian vault as Markdown notes. A note is written automatically after every successful turn, and the agent can also export on demand with the `export_to_obsidian` tool.

**Requires OpenCode >= 2.4 (V2 plugin API) and Node >= 20.** For OpenCode 1.x use version 1.0.0 of this package.

## Install

Add the package to the `plugins` array in your `opencode.json` (project root or `~/.config/opencode/opencode.json`). V1 used `plugin`; V2 uses `plugins`. See [Building plugins](https://opencode.ai/docs/build/plugins), [Server plugins](https://opencode.ai/docs/build/plugins/server) and the [V1 migration guide](https://opencode.ai/docs/build/plugins/migrate-v1).

```json
{
  "plugins": ["@rahulsharma0810/opencode-obsidian-export"]
}
```

The unscoped name `opencode-obsidian-export` on npm is the upstream package (OpenCode 1.x, version 1.x). This fork's V2 releases are published under the scope above. A git spec also works: `github:Rahulsharma0810/Opencode-Obsidian-Export#v2.5.1`.

The plugin can also run as a loose file: copy `index.js` to `~/.config/opencode/plugins/opencode-obsidian-export.js`. A loose file gets no entry options, so use the local config file below.

Then point it at your vault. The vault folder must already exist and be writable; the plugin never creates it.

```bash
# any one of these
export OBSIDIAN_VAULT_PATH="$HOME/MyVault"                                   # environment
echo '{ "vaultPath": "~/MyVault" }' > ~/.config/opencode/obsidian-export.json  # local file
# or "options": { "vaultPath": "~/MyVault" } on the plugin's entry in opencode.json
```

Notes go to `<vault>/OpenCode-Logs/`.

## Configuration

Every setting resolves on its own through four layers. The first layer that has a valid value wins:

1. **Entry options**: the `options` object of this plugin's entry in `opencode.json`:
   `{ "package": "@rahulsharma0810/opencode-obsidian-export", "options": { "vaultPath": "~/MyVault" } }`.
2. **Local file**: a JSON object with the same keys as the options. Looked for at the path in `OBSIDIAN_EXPORT_CONFIG` (an exact file, always wins), else at the first of these that exists: `~/.config/opencode/obsidian-export.json`, `$OPENCODE_CONFIG_DIR/obsidian-export.json`, `$XDG_CONFIG_HOME/opencode/obsidian-export.json` (the last two are for a server whose home is not where its config lives, such as a container). When none exists, `~/.config/opencode/obsidian-export.json` is the default.
3. **Environment variables** (table below).
4. **Defaults**.

The local file is the right place for per-machine settings. It is never synced with your OpenCode config, and it works for services that do not inherit your shell environment (a launchd job, OpenChamber), where environment variables alone do not reach the plugin.

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `vaultPath` | `OBSIDIAN_VAULT_PATH` | none (required) | Vault directory, absolute or starting with `~/`. Must exist and be writable. Without it the plugin loads but writes nothing. |
| `logSubdir` | `OPENCODE_LOG_SUBDIR` | `OpenCode-Logs` | Folder inside the vault. Relative, `/` for nesting (`Shared/OpenCode`), no `..`. |
| `filenameFormat` | `OPENCODE_FILENAME_FORMAT` | `{date} - {title}` | File name template. Tokens: `{date}` (session creation date, `YYYY-MM-DD`), `{hostname}`, `{title}`, `{sessionId}`. No path separators, no other `{tokens}`. `.md` is added. |
| `userName` | `OPENCODE_USER_NAME` | `You` | User label in the transcript. |
| `assistantName` | `OPENCODE_ASSISTANT_NAME` | `Assistant` | Assistant label in the transcript. |
| `sessionPrefix` | `OPENCODE_SESSION_PREFIX` | `Session` | Prefix of the note's H1 title. |
| `projectFolders` | `OPENCODE_PROJECT_FOLDERS` | `true` | New notes go into `<logSubdir>/<project>/` (the git repo of the session's directory; linked worktrees map to their main repo). `false` (or `0`, `no`, `off` in the environment) gives one flat folder. Existing notes never move. |
| (file path) | `OBSIDIAN_EXPORT_CONFIG` | `~/.config/opencode/obsidian-export.json` | Environment variable only: where the local file lives. |

Example `~/.config/opencode/obsidian-export.json`:

```json
{
  "vaultPath": "~/Brain",
  "logSubdir": "_Shared_Systems/Opencode",
  "filenameFormat": "{hostname} - {title}"
}
```

### Validation and reload

- A value with the wrong type, a relative `vaultPath`, a `logSubdir` that is absolute or contains `..`, a `filenameFormat` with a path separator or an unknown token, or a bad `projectFolders`: that one key is ignored in that layer, the next layer (and finally the default) is used. Blank strings and `null` mean "not set". Unknown keys are ignored. All problems found in one load are logged as one `ERROR config: ...` line, once, until they change.
- A local file that is not valid JSON, or not a JSON object, is ignored as a whole.
- Nothing in the plugin throws into OpenCode: hooks catch everything, and the `export_to_obsidian` tool always answers with a message.
- The local file is re-read when its modification time or size changes (checked on each export, no file watcher). Edit it and the next export uses it, no restart needed; a `config reloaded:` line is logged. Entry options only change when OpenCode reloads the plugin; environment variables are read as they are.

### Logs

The plugin never writes to the terminal. At startup it logs one redacted line (home folder shown as `~`, no labels or names) with the resolved settings and the layer each came from:

```
[2026-12-07T16:53:38.965Z] [my-mac] opencode-obsidian-export v2.7.0 loaded. vaultPath=~/Brain (file), logSubdir=_Shared_Systems/Opencode (file), filenameFormat="{hostname} - {title}" (file), projectFolders=true (default), configFile=~/.config/opencode/obsidian-export.json [ok]
```

Every line carries the machine's host name (`[my-mac]`), because a synced vault means several machines can append to the same `.plugin.log`. Every note's front matter has `exported_by: "opencode-obsidian-export <version>"`, so you can tell which version wrote it.

- Normal log: `<vault>/<logSubdir>/.plugin.log`.
- Fallback log: `obsidian-export.log` next to the local config file (`~/.config/opencode/obsidian-export.log` by default; 256 KB, then rotated once). **Errors are always written here too**, and normal lines land here whenever the vault log cannot be written. So a missing or unwritable vault, or no vault configured at all, shows up in a file you can read:

```
[2026-12-07T17:05:24.452Z] [my-mac] ERROR opencode-obsidian-export v2.7.0: vault ~/Brain does not exist, nothing will be written until it does. (...)
[2026-12-07T17:09:10.100Z] [my-mac] ERROR auto export failed for ses_...: Error: vault ~/Brain does not exist
```

The check runs again on every export (a repeated identical error is logged once per 10 minutes), so creating or mounting the vault is enough: the next finished turn writes its note, no restart needed.

## What it does

- **Auto export:** on `session.execution.succeeded` the session is written to its note. Re-exports update the same file (tracked in `.session-index.json`), and renamed sessions have their old file removed. Failed or interrupted runs are skipped.
- **One note per root session:** every descendant (subagent, OpenChamber operator child, workflow agent) is a nested block inside the root's note, delimited by `<!-- session:<id> begin kind=... -->` / `<!-- session:<id> end -->`. A finished turn rewrites only that session's block. Workflow runs with two or more agents get an overview table.
- **`export_to_obsidian` tool:** writes on demand. Inputs: `summary` (narrative written by the agent, placed first in the Agent Context block), `transcript` (`false` writes a standalone summary-only note, named `... Summary.md`), `filename` (override, same tokens), `sessionId` (default: the current session).
- **Agent Context block:** every note starts with YAML front matter and a distilled block (goal, highlights, files touched, tools used, diff stat, tokens, cost) so a future agent can load the note and resume.

```
<vault>/
└── OpenCode-Logs/
    ├── my-repo/
    │   └── 2026-01-31 - Fix login bug Transcript.md
    ├── .session-index.json   ← session → file mapping
    ├── .tree-index.json      ← child → parent, for orphaned children
    └── .plugin.log           ← plugin log (never printed to the terminal)
```

## One log folder, several machines

Several machines can write into one log folder (a synced vault). Notes are safe: a note is named after the host (`{hostname}` in `filenameFormat`) and a note is only ever rewritten by the plugin that has its session. The two index files are shared, so:

- A save re-reads the index and applies only the entries this export changed, so entries another machine wrote in between are kept. Re-read and rename are not one atomic step, so a write landing in that few-millisecond window can still be lost.
- A root session whose index entry is missing is looked up by the `session_id` in its note's front matter (the log folder is scanned once for that session, skipping dot folders, `_merged` and `... Summary.md`), and that note is updated instead of a second one being created. `.plugin.log` records `adopted existing note ...`. Standalone summary notes (`transcript: false`) are not recovered this way.
- To rule out any sharing, give each machine its own `logSubdir` (for example `_Shared_Systems/Opencode/<hostname>`): each then has its own indexes and `.plugin.log`.

## Known limits

- **Compaction:** the plugin reads messages through `ctx.session.context`, which returns only the messages since the last compaction. After a compaction, later exports of that session contain only the part since then.
- Sessions are saved as plaintext. Do not sync the log folder anywhere you would not put a chat transcript, and keep secrets out of chats you export.

## Development

```bash
npm test          # node --test, temp dirs only: never touches a real vault or config file
npm run check     # node --check index.js
```

Tests set `HOME`, the vault and `OBSIDIAN_EXPORT_CONFIG` to a fresh temp directory before loading the plugin (`test/helpers.mjs`). CI runs them on Node 20 and 22.

## License

MIT, see [LICENSE](LICENSE).
