# opencode-obsidian-export

Export your [OpenCode](https://opencode.ai) sessions to an Obsidian vault as Markdown notes. A note is written automatically after every successful turn, and the agent can also export on demand with the `export_to_obsidian` tool.

**Requires OpenCode >= 2.4 (V2 plugin API).** For OpenCode 1.x use version 1.0.0 of this package.

## Install

Add the package to the `plugins` array in your `opencode.json` (project root or `~/.config/opencode/opencode.json`). V1 used `plugin`; V2 uses `plugins`. See [Building plugins](https://opencode.ai/docs/build/plugins), [Server plugins](https://opencode.ai/docs/build/plugins/server) and the [V1 migration guide](https://opencode.ai/docs/build/plugins/migrate-v1).

```json
{
  "plugins": ["opencode-obsidian-export"]
}
```

Then point it at your vault and restart OpenCode:

```bash
export OBSIDIAN_VAULT_PATH="$HOME/MyVault"   # a leading ~ is expanded too
```

Notes go to `<vault>/OpenCode-Logs/`.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `OBSIDIAN_VAULT_PATH` | none (required) | Vault directory. Without it the plugin loads but writes nothing. |
| `OPENCODE_LOG_SUBDIR` | `OpenCode-Logs` | Subfolder inside the vault. |
| `OPENCODE_FILENAME_FORMAT` | `{date} - {title}` | File name template. Tokens: `{date}` (session creation date, `YYYY-MM-DD`), `{hostname}`, `{title}`, `{sessionId}`. `.md` is added. |
| `OPENCODE_USER_NAME` | `You` | User label in the transcript. |
| `OPENCODE_ASSISTANT_NAME` | `Assistant` | Assistant label in the transcript. |
| `OPENCODE_SESSION_PREFIX` | `Session` | Prefix of the note's H1 title. |

## What it does

- **Auto export:** on `session.execution.succeeded` the session is written as `<format> Transcript.md`. Re-exports update the same file (tracked in `.session-index.json`), and renamed sessions have their old file removed. Failed or interrupted runs are skipped.
- **`export_to_obsidian` tool:** writes the note on demand. Inputs: `summary` (narrative written by the agent, placed first in the note's Agent Context block), `transcript` (`false` writes a summary-only note, named `... Summary.md`), `filename` (override, same tokens as above) and `sessionId` (default: the current session). Summary and transcript notes of one session coexist.
- **Agent Context block:** every note starts with YAML front matter and a distilled block (goal, highlights, files touched, tools used, diff stat, tokens, cost) so a future agent can load the note and resume.

```
<vault>/
└── OpenCode-Logs/
    ├── 2026-01-31 - Fix login bug Transcript.md
    ├── 2026-01-31 - Fix login bug Summary.md
    ├── .session-index.json   ← session → file mapping
    └── .plugin.log           ← plugin log (never printed to the terminal)
```

## Known limits

- **Compaction:** the plugin reads messages through `ctx.session.context`, which returns only the messages since the last compaction. After a compaction, later exports of that session contain only the part since then.
- Sessions are saved as plaintext. Do not sync the log folder anywhere you would not put a chat transcript, and keep secrets out of chats you export.

## Development

```bash
node --check index.js
```

## License

MIT, see [LICENSE](LICENSE).
