# claude-agent-coordinator

Several Telegram bots, **one** headless Claude Code coordinator behind them.
Each bot is an entry point with a default specialist; the coordinator answers simple
requests itself and delegates domain work to Claude Code subagents. A small MCP server
decides what a headless browser agent may do whenever Claude Code asks for permission.

Extracted from the system I run every day for my own work, study and routine, with the
personal parts (prompts, integrations) removed.

```mermaid
flowchart LR
  U[User on Telegram] -->|bot A / B / C| C[coordinator.mjs<br/>long polling, allowlist,<br/>per-bot queue]
  C -->|claude -p stream-json<br/>--resume per bot| CC[Claude Code<br/>coordinator prompt]
  CC -->|Agent tool| S[your subagents<br/>~/.claude/agents/*.md]
  C <-->|read / append| B[(shared board<br/>JSONL)]
  CC -. permission prompt .-> A[approver-mcp.mjs<br/>policy per profile]
```

Subagents are not part of this repo: the coordinator names them (`agent` in the config)
and Claude Code loads their definitions from `~/.claude/agents/` or `.claude/agents/`.

## Design decisions

| Problem | Decision |
|---|---|
| Three bots, one brain | One coordinator prompt routes: answer directly, delegate to one specialist, or fan out and synthesize. The entry bot is a hint, not a limit. |
| Bots should know what the others did | A shared JSONL board, last 8 entries from the *other* bots, injected into the user turn. |
| The board carries untrusted text (other agents' answers, web pages) | It goes in the user turn as escaped data, never in the system prompt; `<` is escaped so a payload cannot close the tag or forge a new request. Covered by tests. |
| Agents could touch the bot itself | Agents run in `~/.claude-agent-coordinator/workspace` (or a configured `cwd`), outside the repo, so file edits land there and not in code the watchdog would run. Claude Code's `Read` is not path-scoped by default, so keep `config.json` (bot tokens) out of reach: set `COORDINATOR_CONFIG` to a protected path and/or add a deny rule for it in your Claude Code settings. |
| Long conversations | `--resume` per bot, fresh session after 10 turns; `/new` bumps an epoch so a run that finishes late does not overwrite the clean session. |
| Retrying can repeat side effects | Retry only when the resumed run failed **before any model turn** (`num_turns === 0`), read from the stream. |
| Hung runs | Idle timeout (no stream event in 5 min) and a hard limit; kills the process tree (`taskkill /T` on Windows, the process group on POSIX). |
| UTF-8 split across chunks | Stateful decoder + line buffer in the stream parser. Covered by tests. |
| A bot loop dies but the process lives | Fatal errors exit the process so the watchdog restarts it; network errors back off and retry. |

### approver-mcp: a guardrail for headless browser agents

Passed as `--permission-prompt-tool`, it is consulted for every call that would otherwise
need approval (calls already allowed by settings or the permission mode skip it, so restrict
tools with `--allowedTools` / `--disallowedTools`). Per call it enforces:

- per-profile tool and action allowlists (`read`, `fill`, `submit`); no drag, no right-click;
- `navigate` only over https to allowed hosts (subdomains included, lookalikes rejected);
- upload of exactly one prepared file;
- no paste shortcuts and no cursor-editing keys;
- literal deny phrases checked on every typed value, on the session's accumulated input
  and on URLs (after decoding), with NFKD folding, accent, combining-mark and default-ignorable (zero-width) removal and
  whitespace collapsing;
- after one hit the session turns read-only, and with `stateFile` this survives `--resume`.
  The denial never echoes the matched phrase back to the model.

It is a best-effort guardrail, **not DLP**. Not covered: homoglyphs (Cyrillic "а"),
text reordered by clicking into the middle of a field, links followed by clicking (the
host check applies to `navigate`), and anything outside the browser tools.

## Run

```bash
cp examples/config.example.json config.json   # tokens from @BotFather, your Telegram user id
npm test
npm start                                     # watchdog restarts the coordinator on exit
```

Requires Node ≥ 22 and an authenticated `claude` CLI. No npm dependencies.
On Windows, if `claude` was installed through npm, point `CLAUDE_BIN` to the native
`claude.exe` (spawning `claude.cmd` without a shell fails).
`state/` keeps conversation snippets and session ids in plain text; it is git-ignored.

Approver with a browser agent:

```bash
claude -p "..." \
  --allowedTools "mcp__claude-in-chrome__get_page_text" \
  --mcp-config '{"mcpServers":{"approver":{"command":"node","args":["src/approver-mcp.mjs","{\"profile\":\"read\",\"hosts\":[\"example.com\"],\"denyPatterns\":[\"confidential\"],\"stateFile\":\"state/approver.json\"}"]}}}' \
  --permission-prompt-tool mcp__approver__approve
```

## Layout

```
src/coordinator.mjs    Telegram polling, commands (/status /new /sonnet /opus /haiku), sessions
src/claude-runner.mjs  one headless Claude Code turn with timeouts
src/stream-parser.mjs  incremental stream-json parser
src/board.mjs          shared board + injection-safe formatting
src/approver-mcp.mjs   MCP permission server for headless browser agents
src/watchdog.mjs       restart loop
test/                  node:test, 32 tests
```

## License

MIT
