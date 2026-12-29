# Configuration

Environment variables, models, persona, and the sandbox.

## Setup details

`bun run bot:docker` and `bun run bot:sbx` load the env files
[listed below](#environment). `bot:docker:dev` and `bot:sbx:dev` are the watch
variants. `bun run bot` loads only `.env`.

`bootstrap.sh` reads `.env.docker`. It needs a running daemon and a user that can talk to it (the
`docker` group). Add `INSTALL_BROWSER=0` to skip Chrome (about 1 GB). For a VPS,
`./deploy/setup.sh` does this and installs a systemd service.

A minimal `.env`:

```dotenv
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=...
# or LLM_MODEL
MODEL_MAIN=...

TELEGRAM_BOT_TOKEN=...
# comma-separated numeric IDs
ALLOWED_TELEGRAM_USER_IDS=123456789
```

Keep comments on lines of their own: systemd takes one after a value as part of
it. The `LLM_*` lines are not needed with a `models.json`, and `LLM_BASE_URL`
defaults to OpenRouter.

Any OpenAI-compatible endpoint works. OpenRouter attribution headers are only
added for openrouter.ai. The bot uses long polling, so no inbound ports are
needed.

To use several providers (and switch with `/setmodel`), create
`state/models.json` next to `eien.sqlite`; `models.example.json` shows the
format. Each provider needs a `baseUrl`, and `apiKey` or `apiKeyEnv` (an env var
name) unless its server takes requests without a key. `headers` are sent with
every request; for openrouter.ai they replace the attribution headers. The selected model is `provider/model-id` and persists in
`state/model.json`. Without `models.json` the single `LLM_*` endpoint above is
used.

## Models

`/models` renders every catalog model as a one-tap Telegram button, with `*` on
the active one. Tapping a button switches immediately for all chats and
remembers the choice across restarts (a new message confirms it).
`/setmodel <ref>` does the same from text. A bare model id works when it is
unambiguous; otherwise use `provider/model-id`. Edit `state/models.json` and
restart to add providers, models, or keys.

Give a model that can look at pictures `"input": ["text", "image"]`; photos and
images you send then reach it directly. Without it a model is treated as text
only and gets just the path of the file in the sandbox.

## Environment

Validated by `packages/core/src/env.ts`; empty values count as unset. Secrets
stay in the gateway process, never in prompts, tool results, or the sandbox.

Three files, all gitignored:

- `.env` is shared: LLM, Telegram, `STATE_DIR`, logging.
- `.env.docker` is loaded after `.env` by `bun run bot:docker`, `extensions/docker/bootstrap.sh`, and the systemd deploy.
- `.env.sbx` is loaded after `.env` by `bun run bot:sbx` and `extensions/sbx/bootstrap.sh`.

Tracked examples are `.env.example` and the `.env.example` in each folder of
`extensions/`. Shell environment variables win over all three files, also in the
setup scripts.

| Variable                     | Default                | Purpose                                               |
| ---------------------------- | ---------------------- | ----------------------------------------------------- |
| `STATE_DIR`                  | `state`                | holds `eien.sqlite`                                   |
| `MEMORY_PATH`                | `$STATE_DIR/memory.md` | memory file of private chats                          |
| `MEMORY_MAX_BYTES`           | `65536`                | memory file cap                                       |
| `MAX_AGENT_STEPS`            | `100`                  | model turns per run (hard cap 100)                    |
| `SOUL_PATH`                  | `prompts/SOUL.md`      | persona file                                          |
| `SYSTEM_PROMPT`              | unset                  | replaces persona and operating manual entirely        |
| `SANDBOX_DRIVER`             | `docker`               | which loaded connector to use                         |
| `EXTENSIONS`                 | `./extensions/docker`  | comma-separated connector files, folders, or packages |
| `SANDBOX_DOCKER_IMAGE`       | `eien/sandbox:local`   | image built by `extensions/docker/bootstrap.sh`       |
| `SANDBOX_DOCKER_NETWORK`     | `bridge`               | `bridge` or `none` for the sandbox network            |
| `SBX_NAME`, `SBX_WORKDIR`    | `agent-1`, `/work`     | container name and workspace                          |
| `EXA_MCP_URL`, `EXA_API_KEY` | Exa hosted MCP, unset  | web tools; the key only raises limits                 |
| `TIMEZONE`                   | the host's             | your IANA time zone, for reminders and dates          |
| `LOG_LEVEL`                  | `info`                 | `debug`, `info`, `warn`, `error`                      |

The network and image apply when the container is created. For an existing one,
run `bootstrap.sh` with `RECREATE=1`, which destroys its `/work`; until then the
gateway warns about the difference. The image and setup scripts prepare only
`/work`: another `SBX_WORKDIR` must exist in the sandbox and belong to its user.

## Persona

`prompts/SOUL.md` is the only source of the bot's character: voice,
length, how it handles disagreement and uncertainty. It is kept apart from the
operating manual (tools, sandbox, memory, scheduling) in
`packages/agent/src/prompt.ts`, and from the runtime memory file. Point
`SOUL_PATH` at your own file to replace it.

The system prompt is composed as: persona, operating manual, current memory
(capped at 8 KiB), then the service's prompt hint. Nothing about the character
is hardcoded in the gateway.

## Sandbox

The agent works in whatever `SANDBOX_DRIVER` names. Drivers are connectors
loaded from `EXTENSIONS`; the core knows only the `SandboxBackend` contract in
`packages/sandbox/src/types.ts`. Docker is the default, sbx is optional, and
[extensions/README.md](../extensions/README.md) shows how to connect another service:

```bash
EXTENSIONS=./extensions/myservice.ts
SANDBOX_DRIVER=myservice
```
