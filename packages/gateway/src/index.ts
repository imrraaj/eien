import {
    buildInstructions,
    createAgentRuntime,
    formatSchedules,
    loadSoul,
    memoryPerChat,
    operatingManual,
} from "@eien/agent";
import { createLogger, loadEnv } from "@eien/core";
import type { InboundEvent, InputService, OutputService } from "@eien/core";
import { loadExtensions } from "@eien/extensions";
import { createLlm } from "@eien/llm";
import type { ModelSelection } from "@eien/llm";
import { SandboxRegistry } from "@eien/sandbox";
import { createTelegramService } from "@eien/telegram";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createOutbox } from "./outbox.ts";

/** Room for a long paste, which Telegram delivers in parts of 4096. */
const MAX_INPUT_CHARS = 32_000;
const SHUTDOWN_TIMEOUT_MS = 20_000;
/** The inbound event a reply belongs to. */
type Source = Pick<InboundEvent, "from" | "id">;

/** What the user can type; also registered with Telegram, which offers them after a "/". */
const COMMANDS = [
    { name: "stop", description: "stop what I'm doing, including subagents and queued messages" },
    { name: "reset", description: "clear this chat's context" },
    { name: "schedules", description: "list reminders and repeating tasks" },
    { name: "unschedule", usage: "<name>", description: "cancel one" },
    { name: "model", description: "show the active model" },
    { name: "models", description: "pick a model with buttons (* marks the current one)" },
    { name: "setmodel", usage: "<ref>", description: "switch models (e.g. openrouter/anthropic/claude-sonnet-4.5)" },
    { name: "status", description: "sandbox and limits" },
    { name: "help", description: "list the commands" },
];

const HELP = [
    "Send me a task; I work in the sandbox with bash, read, write, and edit.",
    "",
    ...COMMANDS.map(({ name, usage, description }) => `/${name}${usage ? ` ${usage}` : ""}: ${description}`),
].join("\n");

async function main(): Promise<void> {
    const env = loadEnv();
    const log = createLogger({ level: env.LOG_LEVEL, bindings: { service: "gateway" } });
    if (!env.TELEGRAM_BOT_TOKEN) {
        throw new Error("TELEGRAM_BOT_TOKEN is not set.");
    }
    if (env.ALLOWED_TELEGRAM_USER_IDS.length === 0) {
        throw new Error("ALLOWED_TELEGRAM_USER_IDS is empty. Set your numeric Telegram user ID to lock the bot down.");
    }

    const llm = createLlm(env);
    for (const missing of llm.missingKeys) {
        log.warn("provider has no API key: its variable is not set", missing);
    }
    const sandboxes = new SandboxRegistry();
    await loadExtensions(env.EXTENSIONS, { sandboxes, baseDir: process.cwd(), log });
    const sandbox = await sandboxes.create(env.SANDBOX_DRIVER, {
        name: env.SBX_NAME,
        root: env.SBX_WORKDIR,
        env: process.env,
        stateDir: resolve(env.STATE_DIR, "sandbox", env.SANDBOX_DRIVER),
        log: log.child({ sandbox: env.SANDBOX_DRIVER }),
    });
    const storagePath = `${env.STATE_DIR}/eien.sqlite`;
    const manual = operatingManual(sandbox.name, sandbox.root, sandbox.manual);
    const base = env.SYSTEM_PROMPT ?? `${await loadSoul(env.SOUL_PATH)}\n\n${manual}`;

    // Services register before the runtime opens, so reattached chats get their prompt hints.
    const services: Array<InputService & OutputService> = [
        createTelegramService({
            token: env.TELEGRAM_BOT_TOKEN,
            allowedUsers: new Set(env.ALLOWED_TELEGRAM_USER_IDS),
            commands: COMMANDS.map(({ name, usage, description }) => ({
                name,
                description: usage ? `${usage}: ${description}` : description,
            })),
            // A deaf bot looks healthy from outside; exit so the supervisor restarts us.
            onFatal: () => void setTimeout(() => process.exit(1), 100),
            log,
        }),
    ];
    const outputs = createOutbox(services);
    const memoryPath = resolve(env.MEMORY_PATH ?? join(env.STATE_DIR, "memory.md"));
    const memory = memoryPerChat(memoryPath, outputs.isShared, env.MEMORY_MAX_BYTES);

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
        timeZone: env.TIMEZONE,
        log,
    });

    /** Answer one inbound event directly, without a run. */
    async function reply(event: Source, text: string): Promise<void> {
        const sent = await outputs.send(event.from, { kind: "text", text, request: event.id });
        if (sent.isErr()) {
            log.warn("could not reply", { to: event.from, error: sent.error });
        }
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
            request: event.id,
        });
        if (sent.isErr()) {
            log.warn("could not send model picker", { to, error: sent.error });
        }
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
            case "stop":
                return reply(event, (await runtime.stop(from)) ? "Stopped." : "Nothing is running.");
            case "reset": {
                const { afterRun } = await runtime.reset(from);
                return reply(
                    event,
                    afterRun ? "I'll clear the context once the current run is done." : "Context cleared.",
                );
            }
            case "schedules":
                return reply(event, formatSchedules(await runtime.schedules(from), Date.now(), env.TIMEZONE));
            case "unschedule": {
                // Names may contain spaces, as in "daily report".
                const target = args.join(" ");
                if (!target) {
                    return reply(event, "Usage: /unschedule <name>");
                }
                const cancelled = await runtime.cancelSchedule(from, target);
                return reply(event, cancelled ? `Cancelled "${target}".` : `No schedule named "${target}".`);
            }
            case "model":
                return reply(event, `Model: ${llm.selection.ref}`);
            case "models":
                return offerModels(event);
            case "setmodel": {
                const wanted = args.join(" ").trim();
                if (!wanted) {
                    return offerModels(event);
                }
                const next = llm.select(wanted);
                if (!next) {
                    return reply(event, `No model matches "${wanted}". Use /models to pick one.`);
                }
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
                        `memory: ${memory(from).path}`,
                    ].join("\n"),
                );
            default:
                return reply(event, "Unknown command. Try /help.");
        }
    }

    async function handle(event: InboundEvent): Promise<void> {
        if (event.kind === "command") {
            return command(event);
        }
        if (event.kind === "callback") {
            const index = Number(/^model:(\d+)$/.exec(event.data)?.[1]);
            const entry = Number.isInteger(index) ? llm.catalog[index] : undefined;
            if (!entry) {
                return reply(event, "That choice expired. Run /models again.");
            }
            const next = llm.select(entry.ref);
            if (!next) {
                return reply(event, `No model matches "${entry.ref}".`);
            }
            return setModel(event, next);
        }
        if (event.text.length > MAX_INPUT_CHARS) {
            await Promise.all(event.attachments.map((file) => rm(file.localPath, { force: true })));
            return reply(event, `Message too long (${event.text.length} chars). The limit is ${MAX_INPUT_CHARS}.`);
        }
        if (!event.text && event.attachments.length === 0) {
            return reply(event, "How can I help?");
        }
        const admitted = await runtime.prompt(event.from, event.text, event.id, event.attachments, {
            steer: event.replyToBot === true,
            author: event.author,
        });
        if (admitted.isErr()) {
            await reply(event, `Could not store the attachment: ${admitted.error.message}`);
        }
    }

    let stopping = false;
    const shutdown = async (signal: string) => {
        if (stopping) {
            return;
        }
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

    for (const service of services) {
        await service.start(handle);
    }
    log.info("gateway online", {
        services: services.map((service) => service.name),
        model: llm.selection.ref,
        sandbox: `${sandbox.driver} (${sandbox.name})`,
        storage: storagePath,
        memory: memoryPath,
    });
}

main().catch((error: unknown) => {
    // oxlint-disable-next-line no-console -- startup failed, possibly before there was a logger
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
