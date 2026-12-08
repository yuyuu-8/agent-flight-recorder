# Agent Flight Recorder

A local viewer for Claude Code sessions. It reads the transcripts in `~/.claude/projects`, builds a SQLite index next to them, and serves a web app on localhost. Nothing leaves your machine, and the transcripts are only ever read.

## Status

Working now:

- incremental indexer: only the unread tail of each transcript is parsed
- session list with project filter, text filter and sorting by cost, tokens or tool errors
- session view: virtualized event log, main agent and subagent logs, tool call input and result side by side
- per-session summary: tools, changed files, files only read, token use per model, cost
- full-text search across all sessions, opening the matching event
- timeline: agent lanes, tool calls by duration, prompts, interrupts, denials and compactions, context size over time; idle pauses are squeezed, scroll to zoom
- line diff for `Edit`, `MultiEdit` and `Write` calls
- live tail: a running session grows on screen as Claude Code writes it
- review: trouble signals per session (repeated calls with no change in between, failures in a row, denials, undone edits, many edits to one file in a turn, files reread after a compaction, corrections from the user) and a suggested place to start reading
- compare: tick two sessions in the list to see their metrics, tools, changed files and aligned steps side by side
- export: one session as a single HTML file with no scripts, with secrets, e-mail addresses and home paths masked

Planned: an optional model-written summary of a failed run, cost estimates for sessions without a cost record.

Masking in exports is pattern-based and can miss things. Read an exported file before you share it.

The review is heuristic. It points at places worth reading and does not claim to know the cause.

## Run

Requires Node 22.13 or newer (it uses the built-in `node:sqlite`).

```sh
npm install
npm run build -w @afr/web   # build the web app once
npm run serve               # index, then open http://localhost:4317
```

For UI work, run `npm run serve` and `npm run web` side by side; the Angular dev server on port 4200 proxies `/api` to the backend.

```sh
npm test            # core tests
npm run typecheck   # core and server
```

Export a session without opening the viewer (the id can be shortened to its first characters):

```sh
npm run afr -- export 0f2bc62f -o run.html
```

Options: `--root <dir>` for a different transcripts directory, `--db <file>` for the index location (default `~/.cache/agent-flight-recorder/index.db`), `--port <n>`.

## Layout

| Package | What it holds |
|---|---|
| `packages/core` | transcript parser, SQLite schema, indexer, queries |
| `packages/server` | Fastify API, static hosting, the `afr` CLI |
| `packages/web` | Angular 21 app |

The index is a cache: delete the database file and the next start rebuilds it.

## Notes on the transcript format

The format is undocumented and changes between Claude Code versions. The parser ignores record types and fields it does not know. Cost comes from the `cost-state` records Claude Code writes; sessions without one show no cost.
