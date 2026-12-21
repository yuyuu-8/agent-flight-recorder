# Agent Flight Recorder

A local viewer for Claude Code sessions. It reads the transcripts in `~/.claude/projects`, builds a SQLite index next to them, and serves a web app on localhost. The transcripts are only ever read, and nothing leaves your machine unless you ask for a [model review](#model-review).

![Opening a session, jumping to a trouble signal, reading a diff and the request context, then comparing two runs](docs/demo.gif)

**[Live demo](https://yuyuu-8.github.io/agent-flight-recorder/)**: the whole viewer on made-up sessions, running as a static page. There is no server behind it, so the model review button only explains that, and search is a plain word match in the browser.

The recording and the demo use the sessions that `scripts/demo-data.mjs` writes.

## Status

Working now:

- incremental indexer: only the unread tail of each transcript is parsed
- session list with project filter, text filter and sorting by cost, tokens or tool errors
- session view: virtualized event log, main agent and subagent logs, tool call input and result side by side
- per-session summary: tools, changed files, files only read, token use per model, cost (estimated from tokens, and marked `~`, when the transcript has no cost record)
- full-text search across all sessions, opening the matching event
- timeline: agent lanes, tool calls by duration, prompts, interrupts, denials and compactions, context size over time; idle pauses are squeezed, scroll to zoom
- line diff for `Edit`, `MultiEdit` and `Write` calls
- live tail: a running session grows on screen as Claude Code writes it
- review: trouble signals per session (repeated calls with no change in between, failures in a row, denials, undone edits, many edits to one file in a turn, files reread after a compaction, corrections from the user) and a suggested place to start reading
- compare: tick two sessions in the list to see their metrics, tools, changed files and aligned steps side by side
- export: one session as a single HTML file with no scripts, with secrets, e-mail addresses and home paths masked
- context: for any event, what the model was sent at that point: model and effort, system prompt and tool sizes, every message in order, and the notes the harness added that the conversation log does not show
- model review: on request, Claude reads a digest of the session and says where the run turned and what the agent was missing

Masking in exports is pattern-based and can miss things. Read an exported file before you share it.

The signals are heuristic. They point at places worth reading and do not claim to know the cause.

## Model review

The Review section of a session has a "Review with Claude" button. It sends a digest of the session to the Claude API and shows the answer: a verdict, the steps where the run turned (each opens in the log), what the agent did not know, and what to change next time. The review is stored next to the index, so it is there on the next visit.

- It runs only when you press the button, and the panel shows the size of the request first.
- The digest holds the prompts, each step with its outcome, error output and the heuristic signals. Quiet stretches of a long session are folded into one line each, so a review costs roughly the same for a long session as for a medium one. Secrets are masked by the same patterns as in exports.
- It needs credentials in the environment of the viewer: set `ANTHROPIC_API_KEY`, or sign in with `ant auth login`. The model is `claude-opus-5-5`; set `AFR_REVIEW_MODEL` to use another.
- Behind a proxy, start the viewer with `NODE_USE_ENV_PROXY=1` so that Node honors `HTTPS_PROXY`.

A model's reading of a run can be wrong. Treat it like the signals: a place to start.

## Run

Requires Node 22.13 or newer (it uses the built-in `node:sqlite`).

```sh
npm install
npm run build -w @afr/web   # build the web app once
npm run serve               # index, then open http://localhost:4317
```

For UI work, run `npm run serve` and `npm run web` side by side; the Angular dev server on port 4200 proxies `/api` to the backend.

```sh
npm test            # core and server tests
npm run test:web    # web app tests
npm run typecheck   # core and server
npm run pack        # build everything into ./package, the single package that npx runs
```

To look around without your own transcripts, generate the demo sessions and point the viewer at them:

```sh
node scripts/demo-data.mjs /tmp/afr-demo/projects
npm run serve -- --root /tmp/afr-demo/projects --db /tmp/afr-demo/index.db
```

Export a session without opening the viewer (the id can be shortened to its first characters):

```sh
npm run afr -- export 0f2bc62f -o run.html
```

`npm run demo:site` builds that demo into `packages/web/dist/demo/browser`: the web app in its `demo` configuration plus a snapshot of every answer the API gives for the demo sessions. The `Demo site` workflow publishes it to GitHub Pages on each push to `main`.

`npm run pack` leaves a self-contained package in `./package`: `node package/cli.js` runs it, and `npm publish ./package` would publish it.

Options: `--root <dir>` for a different transcripts directory, `--db <file>` for the index location (default `~/.cache/agent-flight-recorder/index.db`), `--port <n>`.

## Layout

| Package | What it holds |
|---|---|
| `packages/core` | transcript parser, SQLite schema, indexer, queries |
| `packages/server` | Fastify API, static hosting, the `afr` CLI |
| `packages/web` | Angular 21 app |

The index is a cache: delete the database file and the next start rebuilds it.

## Notes on the transcript format

The format is undocumented and changes between Claude Code versions. The parser ignores record types and fields it does not know. Cost comes from the `cost-state` records Claude Code writes. A session without one gets an estimate from its token counts at list prices, which leaves out requests the transcript does not record.

Recent Claude Code versions also log each request to the model next to the conversation, as a delta against the previous request. The Context tab is rebuilt from that log; sessions recorded before it existed have no context view. Conversation turns in a request are matched to the log by position, and a turn that cannot be matched is shown as such instead of guessed.
