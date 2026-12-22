import {
    MemoryStore,
    buildInstructions,
    createAgentRuntime,
    formatSchedules,
    loadSoul,
    operatingManual,
} from "@eien/agent";
import {
    createLogger,
    loadEnv,
    type ConversationFeed,
    type Env,
    type InboundEvent,
    type InputService,
    type OutputService,
} from "@eien/core";
import { createLlm, type ModelSelection } from "@eien/llm";
import { createSandbox, type SandboxConfig } from "@eien/sandbox";
import { createTelegramService } from "@eien/telegram";
import { createWebService } from "@eien/web";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOutbox } from "./outbox.ts";

const MAX_INPUT_CHARS = 8_000;
const SHUTDOWN_TIMEOUT_MS = 20_000;
/** The inbound event a reply belongs to. */
type Source = Pick<InboundEvent, "from" | "id">;

const WEB_APP_DIR = fileURLToPath(new URL("../../../apps/web/dist", import.meta.url));

const HELP = [
    "Send me a task; I work in the sandbox with bash, read, write, and edit.",
    "",
    "/reset: clear this chat's context",
    "/schedules: list reminders and repeating tasks",
    "/unschedule <name>: cancel one",
    "/model: show the active model",
    "/models: pick a model with buttons (* marks the current one)",
    "/setmodel <ref>: switch models (e.g. openrouter/anthropic/claude-sonnet-4.5)",
    "/status: sandbox and limits",
    "/help: this message",
].join("\n");

function sandboxConfig(env: Env): SandboxConfig {
    if (env.SANDBOX_DRIVER === "docker") {
        return {
            driver: "docker",
            name: env.SBX_NAME,
            root: env.SBX_WORKDIR,
            docker: {
                image: env.SANDBOX_DOCKER_IMAGE,
                network: env.SANDBOX_DOCKER_NETWORK,
            },
        };
    }
    return { driver: "sbx", name: env.SBX_NAME, root: env.SBX_WORKDIR };
}

async function main(): Promise<void> {
    const env = loadEnv();
    const log = createLogger({ level: env.LOG_LEVEL, bindings: { service: "gateway" } });
    if (!env.TELEGRAM_BOT_TOKEN && !env.WEB_ACCESS_TOKEN) {
        throw new Error("Nothing to serve: set TELEGRAM_BOT_TOKEN, WEB_ACCESS_TOKEN, or both.");
    }
    if (env.TELEGRAM_BOT_TOKEN && env.ALLOWED_TELEGRAM_USER_IDS.length === 0) {
        throw new Error("ALLOWED_TELEGRAM_USER_IDS is empty. Set your numeric Telegram user ID to lock the bot down.");
    }

    const llm = createLlm(env);
    for (const missing of llm.missingKeys) log.warn("provider has no API key: its variable is not set", missing);
    const sandbox = createSandbox(sandboxConfig(env));
    const storagePath = `${env.STATE_DIR}/eien.sqlite`;
    const memory = new MemoryStore(resolve(env.MEMORY_PATH ?? join(env.STATE_DIR, "memory.md")), env.MEMORY_MAX_BYTES);
    const manual = operatingManual(sandbox.name, sandbox.root);
    const base = env.SYSTEM_PROMPT ?? `${await loadSoul(env.SOUL_PATH)}\n\n${manual}`;

    // The web app reads the transcript through the runtime, which opens after services register.
    let feed: ConversationFeed | undefined;
    const readyFeed = (): ConversationFeed => {
        if (!feed) throw new Error("the conversation feed was used before the runtime opened");
        return feed;
    };
    const lateFeed: ConversationFeed = {
        history: (from, options) => readyFeed().history(from, options),
        subscribe: (from, after, listener) => readyFeed().subscribe(from, after, listener),
    };

    // Services register before the runtime opens, so reattached chats get their prompt hints.
    const services: Array<InputService & OutputService> = [];
    if (env.TELEGRAM_BOT_TOKEN) {
        services.push(
            createTelegramService({
                token: env.TELEGRAM_BOT_TOKEN,
                allowedUsers: new Set(env.ALLOWED_TELEGRAM_USER_IDS),
                // A deaf bot looks healthy from outside; exit so the supervisor restarts us.
                onFatal: () => void setTimeout(() => process.exit(1), 100),
                log,
            }),
        );
    }
    if (env.WEB_ACCESS_TOKEN) {
        services.push(
            createWebService({
                token: env.WEB_ACCESS_TOKEN,
                host: env.WEB_HOST,
                port: env.WEB_PORT,
                feed: lateFeed,
                filesDir: `${env.STATE_DIR}/web-files`,
                staticDir: WEB_APP_DIR,
                origins: env.WEB_ORIGIN,
                log,
            }),
        );
    }
    const outputs = createOutbox(services);

    const runtime = await createAgentRuntime({
        storagePath,
        models: llm.models,
        model: llm.selection,
        maxTurns: env.MAX_AGENT_STEPS,
        sandbox,
        web: { mcpUrl: env.EXA_MCP_URL, exaApiKey: env.EXA_API_KEY },
        outbox: outputs,
        memory,
        instructions: (service, memoryText) => buildInstructions(base, outputs.promptHint(service), memoryText),
        workerManual: manual,
        log,
    });
    feed = runtime;

    /** Answer one inbound event directly, without a run. */
    async function reply(event: Source, text: string): Promise<void> {
        const sent = await outputs.send(event.from, { kind: "text", text, request: event.id });
        if (sent.isErr()) log.warn("could not reply", { to: event.from, error: sent.error });
    }

    /** Render the model catalog as one-click buttons; the active model is starred. */
    async function offerModels(event: Source): Promise<void> {
        const to = event.from;
        const active = llm.selection.ref;
        if (to.service !== "telegram") {
            const lines = llm.catalog.map((entry) => `${entry.ref === active ? "*" : " "} ${entry.ref}`);
            return reply(event, ["Pick a model with /setmodel <ref>.", ...lines].join("\n"));
        }
        const choices = llm.catalog.map((entry, index) => ({
            label: `${entry.ref === active ? "*" : "  "} ${entry.ref}`,
            data: `model:${index}`,
        }));
        const sent = await outputs.send(to, {
            kind: "choices",
            text: "Pick a model. * marks the current one.",
            choices,
        });
        if (sent.isErr()) log.warn("could not send model picker", { to, error: sent.error });
    }

    /** Switch the live runtime and remember the choice across restarts. */
    async function setModel(event: Source, next: ModelSelection): Promise<void> {
        await runtime.setModel({ provider: next.provider, modelId: next.modelId });
        try {
            llm.remember(next);
        } catch (error) {
            log.warn("could not persist model selection", { ref: next.ref, error });
        }
        return reply(event, `Model set to ${next.ref}.`);
    }

    async function command(event: Extract<InboundEvent, { kind: "command" }>): Promise<void> {
        const { from, name, args } = event;
        switch (name) {
            case "start":
            case "help":
                return reply(event, HELP);
            case "reset": {
                const { afterRun } = await runtime.reset(from);
                return reply(
                    event,
                    afterRun ? "I'll clear the context once the current run is done." : "Context cleared.",
                );
            }
            case "schedules":
                return reply(event, formatSchedules(await runtime.schedules(from), Date.now()));
            case "unschedule": {
                const target = args[0];
                if (!target) return reply(event, "Usage: /unschedule <name>");
                const cancelled = await runtime.cancelSchedule(from, target);
                return reply(event, cancelled ? `Cancelled "${target}".` : `No schedule named "${target}".`);
            }
            case "model":
                return reply(event, `Model: ${llm.selection.ref}`);
            case "models":
                return offerModels(event);
            case "setmodel": {
                const wanted = args.join(" ").trim();
                if (!wanted) return offerModels(event);
                const next = llm.select(wanted);
                if (!next) return reply(event, `No model matches "${wanted}". Use /models to pick one.`);
                return setModel(event, next);
            }
            case "status":
                return reply(
                    event,
                    [
                        `sandbox: ${sandbox.driver} (${sandbox.name}, ${sandbox.root})`,
                        `model: ${llm.selection.ref}`,
                        `max turns/run: ${env.MAX_AGENT_STEPS}`,
                        `storage: ${storagePath}`,
                        `memory: ${memory.path}`,
                    ].join("\n"),
                );
            default:
                return reply(event, "Unknown command. Try /help.");
        }
    }

    async function handle(event: InboundEvent): Promise<void> {
        if (event.kind === "command") return command(event);
        if (event.kind === "callback") {
            const index = Number(/^model:(\d+)$/.exec(event.data)?.[1]);
            const entry = Number.isInteger(index) ? llm.catalog[index] : undefined;
            if (!entry) return reply(event, "That choice expired. Run /models again.");
            const next = llm.select(entry.ref);
            if (!next) return reply(event, `No model matches "${entry.ref}".`);
            return setModel(event, next);
        }
        if (event.text.length > MAX_INPUT_CHARS) {
            await Promise.all(event.attachments.map((file) => rm(file.localPath, { force: true })));
            return reply(event, `Message too long (${event.text.length} chars). The limit is ${MAX_INPUT_CHARS}.`);
        }
        if (!event.text && event.attachments.length === 0) return reply(event, "How can I help?");
        const admitted = await runtime.prompt(event.from, event.text, event.id, event.attachments, {
            steer: event.replyToBot === true,
            author: event.author,
        });
        if (admitted.isErr()) await reply(event, `Could not store the attachment: ${admitted.error.message}`);
    }

    let stopping = false;
    const shutdown = async (signal: string) => {
        if (stopping) return;
        stopping = true;
        log.info("shutting down", { signal });
        // Stay under systemd's TimeoutStopSec=30; unfinished work is durable and resumes.
        setTimeout(() => {
            log.warn("shutdown took too long; exiting");
            process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS).unref();
        try {
            await Promise.allSettled(services.map((service) => service.stop()));
            await runtime.close();
            await sandbox.close?.();
        } catch (error) {
            log.error("shutdown failed", { error });
            process.exit(1);
        }
        process.exit(0);
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));

    for (const service of services) await service.start(handle);
    log.info("gateway online", {
        services: services.map((service) => service.name),
        model: llm.selection.ref,
        sandbox: `${sandbox.driver} (${sandbox.name})`,
        storage: storagePath,
        memory: memory.path,
    });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
