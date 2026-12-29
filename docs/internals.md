# Internals

How the code is put together.

## Architecture

```
 Telegram ─┬─> gateway ─> agent runtime ─> outbox ───┬─> Telegram
 ...      ─┘   commands   (@eien/agent)   (gateway)  └─> ...
                              │
                              ├─ pi-durable + SQLite (state/eien.sqlite)
                              └─ sandbox (a connector in extensions/; Docker by default)
```

The agent loop knows only **addresses** (`{ service, chat }`), never the
services behind them. Every service limit lives in its own service: Telegram's
rich messages, 20 MB downloads, 50 MB uploads, and typing
indicators are all in `@eien/telegram`.

- **Input services** implement `InputService` (`start(sink)`, `stop()`) and emit
  `message`, `command` or `callback` (a tapped choice) events. Attachments arrive as host temp files; the
  runtime copies them into `/work/uploads`.
- **Output services** implement `OutputService` (`send(chat, message)`) and
  receive `text`, `partial` (an answer being written), `choices`, `file`, and
  `status` (`working`, `queued`, `steered`, `stopped`, `idle`) messages. A limit
  they cannot meet (a file too large, say) comes back as a typed
  `DeliveryFailed`, never a throw. Each renders them its own way or ignores them.
  A service can also contribute a `promptHint`, which is added to the system
  prompt for its chats. One with group chats needs `isShared`: without it they
  use the memory file of the private chats.
- The gateway's outbox strips em dashes from everything the bot sends, whatever
  the service.

Adding a service means implementing both interfaces and listing it in `services` in
`packages/gateway/src/index.ts`.

## Layout

```
packages/core/        service contracts, env schema, logger, formatting
prompts/              persona (SOUL.md)
packages/agent/       durable runtime, tools, file handling, schedules, subagents
packages/telegram/    Telegram input + output service
packages/gateway/     composition root, commands, and the outbox
packages/llm/         pi-ai model registry for an OpenAI-compatible endpoint
packages/sandbox/     sandbox contract, driver registry, timeouts
packages/extensions/  extension loader, API, and helpers for connectors
extensions/           sandbox connectors, each with its own setup (docker, sbx)
tests/                tests, one folder per package
deploy/               systemd setup and teardown, server runbook
```

## Errors and validation

- **Expected failures are values.** Anything a caller can act on returns a
  `better-result` `Result` with a `TaggedError`: sandbox paths and commands
  (`InvalidPath`, `CommandFailed`, `EditFailed`), the web client (`InvalidWebInput`,
  `WebFailed`), delivery (`DeliveryFailed`), schedules (`ScheduleRejected`),
  attachment downloads (`DownloadFailed`).
- **Tools reach the model through one adapter,** `fromResult` in
  `packages/agent/src/tool-result.ts`: `Ok` becomes the tool output, `Err` a tool
  error carrying its message.
- **Bugs and bad config still throw:** a missing token, a relative workspace root,
  a missing binary. pi-durable task phases also throw by
  contract.
- **Untrusted data is parsed, not cast:** Zod for env and Exa responses, pi-schema
  for tool arguments (pi-durable builds the model's tool schemas from it).

## Checks

```bash
bun run check    # typecheck, format check and tests, at the same time
bun run lint     # oxlint
```

`bun run test` runs the test files in parallel. The suite includes an end-to-end
runtime test against a fake model server, covering restarts and duplicate
requests, on a real SQLite file.
