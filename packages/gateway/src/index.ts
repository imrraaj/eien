import {
    buildInstructions,
    createAgentRuntime,
    loadSoul,
    memoryPerChat,
    operatingManual,
    workerManual,
} from "@eien/agent";
import { createLogger, loadEnv } from "@eien/core";
import type { InboundEvent, InputService, OutboundMessage, OutputService } from "@eien/core";
import { loadExtensions } from "@eien/extensions";
import { createLlm } from "@eien/llm";
import type { ModelSelection } from "@eien/llm";
import { SandboxRegistry } from "@eien/sandbox";
import { createTelegramService } from "@eien/telegram";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createOutbox } from "./outbox.ts";
import { factsReply, helpReply, literal, scheduleNamed, schedulesReply } from "./replies.ts";

/** Room for a long paste, which Telegram delivers in parts of 4096. */
const MAX_INPUT_CHARS = 32_000;
const SHUTDOWN_TIMEOUT_MS = 20_000;
/** What a model's button sends back. Not its place in the list, which changes; the ref may be longer than Telegram allows. */
const modelChoice = (ref: string): string => `model:${Bun.hash(ref).toString(36)}`;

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
    for (const ref of llm.unknownModels) {
        log.warn("selected model is not in the catalog", { ref, using: llm.selection.ref });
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
    const environment = [sandbox.name, sandbox.root, sandbox.manual] as const;
    const base = env.SYSTEM_PROMPT ?? `${await loadSoul(env.SOUL_PATH)}\n\n${operatingManual(...environment)}`;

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
        workerManual: workerManual(...environment),
        timeZone: env.TIMEZONE,
        log,
    });

    /** Replies on their way, one after the other per chat. */
    const replies = new Map<string, Promise<void>>();

    /** Send a direct answer in the background: it may be repeated for minutes, and other chats are waiting. */
    function respond(event: InboundEvent, message: OutboundMessage): void {
        const to = event.from;
        const key = `${to.service}:${to.chat}`;
        const sending = (replies.get(key) ?? Promise.resolve()).then(async () => {
            const sent = await outputs.send(to, message);
            if (sent.isErr()) {
                log.warn("could not reply", { to, error: sent.error });
            }
            if (replies.get(key) === sending) {
                replies.delete(key);
            }
        });
        replies.set(key, sending);
    }

    /** Answer one inbound event directly, without a run. */
    function reply(event: InboundEvent, text: string): void {
        respond(event, { kind: "text", text, request: event.id });
    }

    /** Render the model catalog as one-click buttons; the active model is starred. */
    function offerModels(event: InboundEvent): void {
        const active = llm.selection.ref;
        if (event.from.service !== "telegram") {
            const lines = llm.catalog.map((entry) => `${entry.ref === active ? "*" : " "} ${entry.ref}`);
            return reply(event, ["Pick a model with /setmodel <ref>.", ...lines].join("\n"));
        }
        const choices = llm.catalog.map((entry) => ({
            label: `${entry.ref === active ? "*" : "  "} ${entry.ref}`,
            data: modelChoice(entry.ref),
        }));
        respond(event, {
            kind: "choices",
            text: "Pick a model. * marks the current one.",
            choices,
            request: event.id,
        });
    }

    /** Switch the live runtime and remember the choice across restarts. */
    async function setModel(event: InboundEvent, next: ModelSelection): Promise<void> {
        await runtime.setModel({ provider: next.provider, modelId: next.modelId });
        try {
            llm.remember(next);
        } catch (error) {
            log.warn("could not persist model selection", { ref: next.ref, error });
        }
        return reply(event, `Model set to **${literal(next.ref)}**.`);
    }

    async function command(event: Extract<InboundEvent, { kind: "command" }>): Promise<void> {
        const { from, name, args } = event;
        switch (name) {
            case "start":
            case "help":
                return reply(event, helpReply(COMMANDS));
            case "stop":
                return reply(event, (await runtime.stop(from)) ? "Stopped." : "Nothing is running.");
            case "reset": {
                const { afterRun } = await runtime.reset(from);
                return reply(
                    event,
                    afterRun
                        ? "I'll clear the context at the next step of the current run, which may end without an answer."
                        : "Context cleared.",
                );
            }
            case "schedules":
                return reply(event, schedulesReply(await runtime.schedules(from), Date.now(), env.TIMEZONE));
            case "unschedule": {
                // Names may contain spaces, as in "daily report".
                const target = args.join(" ");
                if (!target) {
                    return reply(event, String.raw`Usage: /unschedule \<name>`);
                }
                const name = scheduleNamed(await runtime.schedules(from), target);
                const cancelled = name !== undefined && (await runtime.cancelSchedule(from, name));
                return reply(
                    event,
                    cancelled ? `Cancelled **${literal(target)}**.` : `No schedule named **${literal(target)}**.`,
                );
            }
            case "model":
                return reply(event, `Model: **${literal(llm.selection.ref)}**`);
            case "models":
                return offerModels(event);
            case "setmodel": {
                const wanted = args.join(" ").trim();
                if (!wanted) {
                    return offerModels(event);
                }
                const next = llm.select(wanted);
                if (!next) {
                    return reply(event, `No model matches **${literal(wanted)}**. Use /models to pick one.`);
                }
                return setModel(event, next);
            }
            case "status":
                return reply(
                    event,
                    factsReply({
                        Model: llm.selection.ref,
                        Sandbox: `${sandbox.driver} (${sandbox.name}, ${sandbox.root})`,
                        "Steps per run": env.MAX_AGENT_STEPS,
                        Memory: memory(from).path,
                        Storage: storagePath,
                    }),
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
            const entry = llm.catalog.find(({ ref }) => modelChoice(ref) === event.data);
            const next = entry && llm.select(entry.ref);
            if (!next) {
                return reply(event, "That choice expired. Run /models again.");
            }
            return setModel(event, next);
        }
        if (event.text.length > MAX_INPUT_CHARS) {
            await Promise.all(event.attachments.map((file) => rm(file.localPath, { force: true })));
            return reply(event, `Message too long (${event.text.length} chars). The limit is ${MAX_INPUT_CHARS}.`);
        }
        const admitted = await runtime.prompt(event.from, event.text, event.id, event.attachments, {
            steer: event.replyToBot === true,
            author: event.author,
        });
        if (admitted.isErr()) {
            reply(event, `Could not store the attachment: ${admitted.error.message}`);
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
            for (const stopped of await Promise.allSettled(services.map((service) => service.stop()))) {
                if (stopped.status === "rejected") {
                    log.warn("service did not stop cleanly", { error: stopped.reason });
                }
            }
            try {
                await runtime.close();
            } finally {
                await sandbox.close?.();
            }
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
