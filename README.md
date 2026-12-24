<img src="assets/logo-red.svg" alt="eien logo: the character 永, eternity" width="96">

# eien

**An always-on personal agent that lives in Telegram.** Ask a question, send a
photo, set a reminder, or hand over a whole task. It searches the web, runs code
in its own sandbox, remembers what you tell it, and reports back in the chat.
The name is 永遠, Japanese for "eternity": it stays on, and picks up where it left
off after a restart.

[![eien answering questions, reading a photo, plotting a chart, and running scheduled tasks in Telegram](assets/demo.webp)](assets/demo.mp4)

The preview is sped up. Watch the full demo (1:42): [wide](assets/demo.mp4) or
[vertical](assets/demo-vertical.mp4).

## What it does

| You want to                        | eien                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| Get an answer                      | writes it into the chat as it goes, with headings, lists, and tables          |
| Know what is happening now         | searches the web and links its sources                                        |
| Ask about a photo or a document    | looks at the picture, or opens the file in its sandbox                        |
| Get something made                 | runs commands and scripts, then sends you the chart, document, or file        |
| Be reminded, or have it done daily | takes "every weekday at 9am" and runs it on time                              |
| Look into several things at once   | hands them to background workers and brings the results together              |
| Not repeat yourself                | keeps your preferences in memory, separately for private chats and each group |

It is self-hosted, answers only the people you allow, and works with any
OpenAI-compatible model; photos need one that can [see images](docs/configuration.md#models).

## Quick start

You need [Bun](https://bun.sh), Docker, a bot token from
[@BotFather](https://t.me/BotFather), and an API key for any OpenAI-compatible
model.

```bash
cp .env.example .env                              # add your model, bot token, and Telegram user ID
cp extensions/docker/.env.example .env.docker
bun install
./extensions/docker/bootstrap.sh                  # build the sandbox
bun run bot:docker
```

Then message your bot. `/help` lists its commands.

To keep it running on a server, `sudo ./deploy/setup.sh` installs it as a
service: see [deploy/README.md](deploy/README.md).

## Learn more

- [Using eien](docs/usage.md): commands, groups, files, memory, and schedules
- [Configuration](docs/configuration.md): settings, models, persona, and the sandbox
- [Internals](docs/internals.md): architecture, code layout, and tests
- [Extensions](extensions/README.md): connect another sandbox

Built with [Bun](https://bun.sh), TypeScript, and pi-durable. Commands run in a
Docker container, and conversations are kept in SQLite.
