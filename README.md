# @guihal/pi-rich-compaction

[![npm version](https://img.shields.io/npm/v/@guihal/pi-rich-compaction)](https://www.npmjs.com/package/@guihal/pi-rich-compaction)
[![npm downloads](https://img.shields.io/npm/dm/@guihal/pi-rich-compaction)](https://www.npmjs.com/package/@guihal/pi-rich-compaction)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-blue.svg)](https://www.typescriptlang.org/)

Rich, coding-session-aware compaction extension for
[pi-coding-agent](https://github.com/earendil-works/pi). Replaces the default
compaction with a dense structured summary — session narrative, verbatim user
requests, decisions, files & code, next steps, critical context — so a long
coding session survives token compaction without losing the plot.

## Skill Restore

The package ships a **Skill Restore** feature:

1. The harness tracks every `SKILL.md` file read during the session
   (`~/.pi/skills/`, `~/.pi/agent/skills/`, `~/.agents/skills/`).
2. The summarizer child session is given that list and marks which skills are
   critical for continuation.
3. Those skills are prepended to the compaction summary as a
   `## Restored Skills (read first)` block, so the resuming model sees them at
   the very top.

This keeps important procedural knowledge (e.g. task-simple, ui-standards,
pi-pipeline) alive across a compaction instead of losing it in the summary.

## Installation

### 1. Symlink or copy (fastest)

```bash
ln -s "$(pwd)/src/index.ts" ~/.pi/agent/extensions/pi-rich-compaction.ts
```

pi auto-loads extensions from `~/.pi/agent/extensions/` on the next session.

### 2. From npm

```bash
npm install @guihal/pi-rich-compaction
```

then wire the entry point into your extension loader (see
[pi docs](https://github.com/earendil-works/pi/tree/main/packages/coding-agent)).

### 3. Manual

Copy `src/index.ts` plus the contents of `assets/` into your own extension
directory and point the extension at them.

> The package ships helper scripts under `assets/scripts/` — they are
> auto-deployed into each compaction artifact directory, so no manual setup is
> needed.

## Prerequisites

- **`jq`** must be in `PATH` (used by `verdict.sh` and the dynamic
  `important_skills` jq pattern in the Skill Restore section).
- **Bun runtime** — the extension uses `import.meta.url` resolution and ESM.
  If you target Node only, bundle via `tsup` or `bun build`.
- **`@earendil-works/pi-coding-agent` ^0.79.4** must be available in the host
  environment (the pi extension loader resolves it).

## Usage

Once loaded, compaction in any pi session automatically routes through this
extension. The orchestrator dumps `conversation.md`, `previous-summary.md`,
`file-operations.md` and `skills-read.md`, spawns a summarizer child session,
and applies the verified summary back into the session.

The summarizer runs on the **same model as the current session** — no separate
model configuration required (a stale dedicated model was the cause of a
silent failure; see Troubleshooting).

## Configure

Override defaults via environment variables:

| Env var | Purpose | Default |
| ------- | ------- | ------- |
| `PI_RICH_COMPACTORS_DIR` | Location of `rich.md` / `rich.json` | `~/.pi/agent/compactors` |
| `PI_RICH_COMPACTION_BASE_DIR` | Location of compaction artifacts | `~/.pi/agent/compaction` |
| `PI_RICH_PACKAGE_ROOT` | Package root for assets resolution | one level up from `src/index.ts` |

## rich.json

Place `rich.json` in the compactor dir. Example:

```json
{
  "name": "rich",
  "enabled": true,
  "model": null,
  "prompt_file": "rich.md",
  "thinking": "low",
  "timeout_min": 10,
  "max_context_chars": 200000,
  "fallback": "in-process"
}
```

`model: null` inherits the current session model. See `assets/rich.md` for the
child summarizer system prompt.

## Tests

```bash
bun install
bun test tests/
```

## Troubleshooting

### Compaction summary has no `## Restored Skills` block

The summarizer child session failed to produce a `verdict.json`. Check the
latest artifact dir under `~/.pi/agent/compaction/<session>/rich-*/` for
`summarizer.log` — a `400 Invalid model name` means the config pointed at a
model the provider doesn't serve. Fix: set `"model": null` in `rich.json` so
the summarizer inherits the session model, then retry compaction.

### `jq: command not found`

The `verdict.sh` script and Skill Restore jq pattern require `jq`. Install it
(`apt install jq`, `brew install jq`, `pacman -S jq`).

### Extension not loading

Confirm `pi-rich-compaction.ts` (or the package entry) is inside
`~/.pi/agent/extensions/` and that `@earendil-works/pi-coding-agent` resolves
(`npm ls @earendil-works/pi-coding-agent`). Restart the pi session.

## Built With

- [pi-coding-agent](https://github.com/earendil-works/pi) — host agent runtime
- [Bun](https://bun.sh) — runtime & test runner
- [TypeScript](https://www.typescriptlang.org/) — language

## Contributing

Pull requests are welcome. For significant changes, please open an issue first
to discuss what you would like to change. Make sure `bun test tests/` passes
and update the tests if you change behaviour. See
[CONTRIBUTING](.github/PULL_REQUEST_TEMPLATE.md) for the PR checklist.

## Versioning

This project uses [SemVer](https://semver.org/). Current version: `0.1.0`.

## Author

- [Guihal](https://github.com/Guihal) — initial work

## License

This project is licensed under the MIT License — see the
[LICENSE](LICENSE) file for details.

## Acknowledgments

- The [pi-coding-agent](https://github.com/earendil-works/pi) team for the
  extension API
- The [PurpleBooth README template](https://github.com/PurpleBooth/a-good-readme-template)
  and [readme-best-practices](https://github.com/jehna/readme-best-practices)
  for structure inspiration
- The npm docs team for `package.json` guidance
