# pi-rich-compaction

Rich structured compaction extension for [pi-coding-agent](https://github.com/earendil-works/pi-coding-agent).
Replaces the default compaction with a dense, coding-session-aware summary (session narrative, verbatim user requests, decisions, files & code, next steps, critical context).

Also includes the **Skill Restore** feature: skills read during a session are detected, the child summarizer marks which ones are critical for continuation, and they are prepended to the compaction summary so the resuming model sees them at the top.

## Install

Drop or symlink `src/index.ts` into `~/.pi/agent/extensions/` (pi auto-loads on next session):

```bash
ln -s "$(pwd)/src/index.ts" ~/.pi/agent/extensions/pi-rich-compaction.ts
```

The package also ships helper scripts under `assets/scripts/` — they are auto-deployed into each compaction artifact directory, so no manual setup is needed.

## Configure

Override defaults via env vars:

- `PI_RICH_COMPACTORS_DIR` — location of `rich.md` / `rich.json` (default: `~/.pi/agent/compactors`)
- `PI_RICH_COMPACTION_BASE_DIR` — location of compaction artifacts (default: `~/.pi/agent/compaction`)
- `PI_RICH_PACKAGE_ROOT` — package root for assets resolution (default: one level up from `src/index.ts`)

Place `rich.json` in the compactor dir. See `assets/rich.md` for the child summarizer system prompt.

## Prerequisite

- **`jq`** must be in PATH (used by `verdict.sh` and the dynamic `important_skills` jq pattern in the Skill Restore section).
- **Bun runtime** (uses `import.meta.url` resolution + ESM). If you target Node, you'll need to bundle via `tsup` or `bun build`.
- **`@earendil-works/pi-coding-agent` ^0.79.4** must be available in the host environment (pi extension loader resolves it).

## Tests

```bash
bun install
bun test tests/
```

## License

MIT
