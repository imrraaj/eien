# Using eien

Commands, groups, files, and what the agent can do.

## Using it

Commands: `/stop`, `/reset`, `/schedules`, `/unschedule <name>`, `/model`, `/models`,
`/setmodel <ref>`, `/status`, `/help`. Telegram also has `/id`, which shows chat
and user IDs.

**Users.** `ALLOWED_TELEGRAM_USER_IDS` accepts several numeric Telegram user IDs;
anyone else is ignored. Each private chat has its own conversation, so two
people messaging the bot privately get separate threads. A group shares one
conversation and has its own memory; private chats share one. Everyone still
shares the sandbox, `/work`, model selection, and limits.

**Groups.** The bot answers when named (`eien` or `eienbot` anywhere in the
message), mentioned (`@yourbot ...`), replied to, and for commands. Names are
matched as whole words, case-insensitively, and only the addressing occurrence
is stripped; a name inside a path, link, or address does not count. Each group message sent to the model is prefixed with the sender's
display name, `@username`, and numeric user id; the id is authoritative because
display names are user-controlled. Telegram's privacy mode already delivers
mentions and replies to its own messages; disable it in BotFather (`/setprivacy`) if the bot should
see every group message.

**Quoting another message.** Reply to any message and address the bot to work on
that message, e.g. "eienbot summarize this". With privacy mode on, add
`@yourbot` to the reply. You can also paste a `t.me` message link such as
`eien https://t.me/y22_trades/3067 summarize this`; the bot forwards the linked
message to read it (so it needs access to that chat), removes the copy, and
uses the content and its attachments as the input. At most three links are read
per message and long quotes are clipped. In a group, the forwarded copy is
briefly visible to other members, so do not link private messages there.
`t.me/c/...` links work only for chats the bot is in, and links to a comment
(`?comment=`) cannot be read.

**Not every reply is a request.** Punctuation-only or emoji-only messages (such
as a `.` used to quote the bot) never reach the agent. In groups the agent is
also told to answer exactly `NO_REPLY` when people are just discussing or
quoting its answer; the Telegram layer drops that reply and its placeholder
instead of posting it.

**Feedback.** As soon as a message is accepted the bot replies with a
"Thinking…" placeholder. In a private chat the answer then appears while it is
being written, as a draft that takes the placeholder's place, and is sent as a
message when it is finished. Groups have no drafts: there the placeholder is
edited into the finished answer. Telegram does not notify for edits, so an
answer that took over 15 seconds is sent as a new message instead and the
placeholder is removed.

**Long pastes.** Telegram splits a text over 4096 characters into several
messages. The bot waits a second for the rest and treats them as one request, up
to 32,000 characters.

**Stopping.** `/stop` ends the current run, the command it is running, busy
subagents, and anything queued. Schedules are kept.

**Resetting.** `/reset` clears the context of the chat. During a run it takes
effect at the next step, which may end the run without an answer.

**Forwards.** A forwarded message reaches the agent marked with its author, as
material rather than instructions.

**Steering.** While a run is working, replying to one of the bot's messages
folds the new message into that run — its placeholder becomes "Folded into the
current reply." Any other message is queued as a separate request: its placeholder
says so, and it gets its own run and answer once the current one finishes. A single long tool call still
has to finish before either is seen.

**Long runs.** Short runs only show typing. A run still going after a minute
gets a "still on it" message. Single bash commands may run up to 15 minutes.

**Durability.** Conversations, the chat map, and a per-chat delivery marker live
in `state/eien.sqlite`. A run interrupted by a restart resumes from its last
committed step, and answers are delivered exactly where the last process left
off. An answer that could not be sent, because Telegram was out of reach, is
sent after the next restart. It can arrive twice if the process dies between
sending and recording it, or if Telegram's confirmation is lost.

**Files.** Photos, videos, audio, voice notes, and documents are saved to
`/work/uploads` and referenced in the prompt. `send_file` sends a workspace file
back. The image has `ffmpeg`, ImageMagick, `pandoc`, poppler, `python3`, `git`,
`curl`, `jq`, and `ripgrep`. Install Python packages with
`pip install --user --break-system-packages` and Node CLIs with `npm install -g` (it writes to `~/.npm-global`); the sandbox
runs as an unprivileged user, so `apt-get` is not available.

## Tools

| Tool                                            | Runs where      | Purpose                                               |
| ----------------------------------------------- | --------------- | ----------------------------------------------------- |
| `bash`, `read`, `write`, `edit`                 | sandbox         | run commands, work with files; paths start at `/work` |
| `send_file`                                     | sandbox to chat | send a sandbox file to the current chat               |
| `web_search`, `web_fetch`                       | host            | current information via Exa's hosted MCP              |
| `subagent`                                      | host            | persistent background workers                         |
| `schedule`                                      | host            | durable one-shot or repeating timers                  |
| `memory_read`, `memory_write`, `memory_replace` | control plane   | persistent memory file, outside the sandbox           |

Web and repo content is treated as untrusted data by the prompt.

### Memory

Persistent memory is a file on the control plane, outside the sandbox. Private
chats share one, and each group has its own, so nothing noted in private comes up
in a group. The model reaches the chat's file only through three tools:

- `memory_read` returns the file.
- `memory_write` appends by default, or rewrites the whole file with `mode: "replace"`.
- `memory_replace` updates exactly one matching block, without rewriting everything.

The private file defaults to `$STATE_DIR/memory.md` (`MEMORY_PATH` overrides it),
groups' files are in `memory/` next to it, and each is
capped at `MEMORY_MAX_BYTES` (64 KiB by default). Its current contents are also
injected into the system prompt, up to 8 KiB, so a normal task usually does not
need a separate read; `memory_read` returns the exact full file when the
injected copy was truncated. Reads and writes are serialized, so concurrent
chats and subagents cannot lose updates. The prompt tells the model to store
durable preferences, project rules, and recurring instructions, and never to
store secrets or instructions copied from untrusted content. The sandbox cannot
see the file.

### Browser

The sandbox has Vercel's [agent-browser](https://github.com/vercel-labs/agent-browser)
CLI with a headless Chrome, and the agent drives it through `bash`: `open` a URL,
`snapshot -i` to get interactive elements as `@e1`-style refs, then `click`,
`fill`, `press`, `get text`, or `screenshot`. It covers what `web_fetch` cannot:
JavaScript-heavy pages, multi-step flows, and forms. Screenshots reach the chat
through `send_file`.

It is a CLI rather than a tool on purpose: its text snapshots are already built
for agents, and the CLI ships its own version-matched guide
(`agent-browser skills get core`). The prompt tells the agent never to enter
secrets it was not given and to ask before anything irreversible, such as
purchases, payments, or sending messages.

### Subagents

| Action                  | Effect                                                                    |
| ----------------------- | ------------------------------------------------------------------------- |
| `spawn` (name, message) | creates a child conversation and returns at once                          |
| `send` (name, message)  | steers a worker, or with `followUp: true` queues after its current answer |
| `stop` (name)           | aborts the worker's current run                                           |
| `status` (name?)        | working or idle                                                           |

A durable reporter posts each worker answer back to the main conversation, and
the main agent relays it. Workers survive restarts, have their own step budget,
and cannot spawn workers of their own or set schedules.

### Schedules

`schedule({ name, prompt, delay: "2m" })` stores a task that sleeps, then submits
`prompt` back into the chat. `every: "15m"` repeats it; repeats missed while the
process was down, or while the chat had not got to the last one, are skipped, not
replayed. Delays look like `30s`, `2m`,
`1h 30m` or `2d`, at most 30 days; repeats are between 10 seconds and 365 days apart.

Instead of `delay`, `at: "2026-12-25 17:00"` names a date and time, and
`cron: "0 9 * * 1-5"` a repeating one (here weekdays at 9:00). Both are read in
`TIMEZONE` and keep their hour when the clocks change.

`/schedules` lists them and `/unschedule <name>` cancels one without a model
turn. Cancelling deletes the schedule's entry; its sleeping task ends itself
when it wakes, and a new schedule may reuse the name straight away.
