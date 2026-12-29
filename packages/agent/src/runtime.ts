import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, LiveDoc, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import type {
    AgentChange,
    Conversation,
    ConversationId,
    EntryId,
    EntryRecord,
    LiveState,
    SettledSubmissionRecord,
    SubmissionId,
} from "@earendil-works/pi-durable";
import type { MutableModels } from "@earendil-works/pi-ai";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { addressKey, localTime, parseAddressKey } from "@eien/core";
import type { Address, Attachment, Author, DeliveryFailed, Logger, OutboundMessage } from "@eien/core";
import type { CommandFailed, Sandbox } from "@eien/sandbox";
import { Result } from "better-result";
import type { WebOptions } from "./web.ts";
import { Chats, Delivery } from "./chats.ts";
import { answerText, callsTools, wasCutOff } from "./entries.ts";
import { createMemoryTools } from "./memory.ts";
import type { MemoryFor, MemoryStore } from "./memory.ts";
import type { ScheduleInfo } from "./schedule-text.ts";
import { Schedules, createScheduler, removeSchedule, scheduleInfos } from "./schedules.ts";
import { createSubagentExtension, subagentsOf, workerInstructions } from "./subagents.ts";
import { createWorkTools } from "./tools.ts";
import { NoChat, exportFile, intake } from "./transfer.ts";

const CHORD = BACKGROUND_CONTEXT;
/** How long closing waits for an answer that is being sent, so that it can be recorded as sent. */
const CLOSE_GRACE_MS = 5000;

/** Where the runtime sends what the agent says; the gateway routes it to the owning service. */
export interface Outbox {
    send(to: Address, message: OutboundMessage): Promise<Result<void, DeliveryFailed>>;
}

export interface RuntimeOptions {
    storagePath: string;
    models: MutableModels;
    /** Provider and model the agent starts on. */
    model: ModelRef;
    maxTurns: number;
    sandbox: Sandbox;
    web: WebOptions;
    outbox: Outbox;
    /** Durable control-plane memory of each chat. */
    memory: MemoryFor;
    /** System prompt for chats on a service, given the current memory contents. */
    instructions: (service: string, memory: string) => string;
    /** What subagents are told about their environment, after their role. */
    workerManual?: string;
    /** The user's time zone. When set, every message tells the model when it was sent. */
    timeZone?: string;
    log: Logger;
}

export interface ModelRef {
    provider: string;
    modelId: string;
}

/** How to handle an input that arrives while a run is already in flight. */
export interface PromptOptions {
    /** The user replied to the bot: fold this into the running turn instead of queueing a new run. */
    steer?: boolean;
    /** Who sent a shared-chat message; omitted for private chats. */
    author?: Author;
}

/** The durable agent loop. It knows addresses, never the services behind them. */
export interface AgentRuntime {
    /**
     * Start a run, or steer the running one. Attachments go into the sandbox first;
     * failing to store one is the only expected error. Resolves once the message is durably admitted.
     */
    prompt(
        from: Address,
        text: string,
        requestId: string,
        attachments?: ReadonlyArray<Attachment>,
        options?: PromptOptions,
    ): Promise<Result<void, CommandFailed>>;
    /**
     * Clear the chat's context. A run in flight ends first, with its answer or, when it is using tools, after
     * the current ones without an answer; resolves with whether there was one.
     */
    reset(chat: Address): Promise<{ afterRun: boolean }>;
    /** Stop the run in flight, everything queued behind it, and busy subagents. Resolves with whether there was any. */
    stop(chat: Address): Promise<boolean>;
    /** Switch every open conversation and its subagents to another model in the registry. */
    setModel(model: ModelRef): Promise<void>;
    schedules(chat: Address): Promise<Array<ScheduleInfo>>;
    /** False when there is no schedule by that name. */
    cancelSchedule(chat: Address, name: string): Promise<boolean>;
    close(): Promise<void>;
}

/** What the chat is told about an input that got no answer; undefined when it needs no telling. */
function failureText(settled: SettledSubmissionRecord): string | undefined {
    if (settled.status === "done" || settled.reason === "aborted") {
        return undefined;
    }
    if (settled.reason === "turn_limit") {
        return "Hit the step limit. Send another message to continue.";
    }
    if (settled.reason === "reset") {
        return "The context was cleared before that run had an answer.";
    }
    const detail =
        settled.detail === undefined
            ? ""
            : `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}`;
    const run = settled.requestId?.startsWith("schedule:") ? "A scheduled run" : "That run";
    return `${run} failed (${settled.reason}${detail}).`;
}

/** The answer being written, unless the model is only calling tools or still thinking. */
function partialText(live: LiveState | undefined): string {
    const message = live?.generation?.message;
    const entry = message && { model: [message] };
    return entry === undefined || callsTools(entry) ? "" : answerText(entry);
}

/** Names are the sender's to choose: one with brackets or line breaks could pass for a header of its own. */
function plain(name: string): string {
    return name.replaceAll(/[[\]\s]+/g, " ").trim();
}

/** Prefix a shared-chat message with stable sender metadata; the id is authoritative. */
function attributed(text: string, author?: Author): string {
    if (!author) {
        return text;
    }
    const handle = author.username ? ` (@${plain(author.username)})` : "";
    return `[sender: ${plain(author.name)}${handle}, user id: ${author.id}]\n\n${text}`;
}

export async function createAgentRuntime(options: RuntimeOptions): Promise<AgentRuntime> {
    const { sandbox, outbox, timeZone, log } = options;
    const memoryFor = options.memory;
    const images = await createNodePhotonImages();

    /** The chat's memory for its system prompt; a read failure degrades to no injected memory. */
    async function memoryForPrompt(chat: Address): Promise<string> {
        const read = await memoryFor(chat).read();
        if (read.isErr()) {
            log.warn("could not read memory for the prompt", { error: read.error });
            return "";
        }
        return read.value;
    }
    /** The active model; `/setmodel` updates it and reconfigures every open conversation. */
    let currentModel: ModelRef = options.model;

    /** Open conversations by address key, and the reverse for tools that only know the conversation. */
    const conversations = new Map<string, Promise<Conversation>>();
    const addresses = new Map<ConversationId, Address>();

    /**
     * Requests from the chat that are not answered yet, oldest first, to tell their answers from scheduled
     * ones. The chat goes idle when none is left.
     */
    const requests = new Map<ConversationId, Map<SubmissionId, string>>();

    /** The request that `answer` settled; undefined when the chat did not ask for it. */
    async function requestOf(conversationId: ConversationId, answer: EntryId): Promise<string | undefined> {
        const open = requests.get(conversationId);
        if (!open || open.size === 0) {
            return undefined;
        }
        return harness.commit(async (tx) => {
            for (const [id, request] of open) {
                if ((await tx.submission(id))?.answer === answer) {
                    return request;
                }
            }
            return undefined;
        }, CHORD);
    }

    /** The newest entry of each conversation that has been handed to its chat, and who waits for more. */
    const forwarded = new Map<ConversationId, { upTo: number; waiting: Array<{ entry: number; done: () => void }> }>();

    function markForwarded(conversationId: ConversationId, entry: number): void {
        const { upTo, waiting } = forwarded.get(conversationId) ?? { upTo: 0, waiting: [] };
        const reached = Math.max(upTo, entry);
        forwarded.set(conversationId, { upTo: reached, waiting: waiting.filter((each) => each.entry > reached) });
        for (const each of waiting) {
            if (each.entry <= reached) {
                each.done();
            }
        }
    }

    function untilForwarded(conversationId: ConversationId, entry: number): Promise<void> {
        const progress = forwarded.get(conversationId);
        if (!progress || progress.upTo >= entry) {
            return Promise.resolve();
        }
        return new Promise((done) => {
            progress.waiting.push({ entry, done });
        });
    }

    /** Set while shutting down: runs cut short here resume in the next process, so they did not fail. */
    let closing = false;

    /** Answers on their way out, each until it is recorded as delivered. */
    const sending = new Set<Promise<void>>();

    /** Send and log a failed delivery. */
    async function send(to: Address, message: OutboundMessage): Promise<Result<void, DeliveryFailed>> {
        const sent = await outbox.send(to, message);
        if (sent.isErr()) {
            log.error("could not deliver", { to, kind: message.kind, error: sent.error });
        }
        return sent;
    }

    async function deliverFile(conversationId: ConversationId, path: string, caption?: string, signal?: AbortSignal) {
        const to = addresses.get(conversationId);
        if (!to) {
            return Result.err(new NoChat({ message: "this conversation has no chat to send files to" }));
        }
        const request = runningRequest(conversationId, await harness.snapshot(LiveDoc, conversationId, CHORD));
        return exportFile(
            sandbox,
            path,
            caption,
            (message) => outbox.send(to, request === undefined ? message : { ...message, request }),
            signal,
        );
    }

    /** The memory of the chat a conversation works for: its own, or for a subagent that of its parent. */
    async function memoryOf(conversationId: ConversationId): Promise<MemoryStore> {
        const own = addresses.get(conversationId);
        if (own) {
            return memoryFor(own);
        }
        const parent = await harness.commit(async (tx) => {
            for (const [id, chat] of addresses) {
                if ((await subagentsOf(tx, id)).some(([, worker]) => worker === conversationId)) {
                    return chat;
                }
            }
            return undefined;
        }, CHORD);
        if (!parent) {
            throw new Error("this conversation belongs to no chat, so it has no memory");
        }
        return memoryFor(parent);
    }

    const scheduler = createScheduler(timeZone);
    const toolsExtension = defineExtension({
        name: "eien-tools",
        tasks: [scheduler.task],
        tools: [...createWorkTools(sandbox, options.web, deliverFile), ...createMemoryTools(memoryOf), scheduler.tool],
    });
    /** How a worker differs from its chat. What it schedules would run where nobody sees it. */
    const workerSettings = (name: string) =>
        ({
            instructions: workerInstructions(name, options.workerManual ?? ""),
            tools: { remove: [scheduler.tool] },
        }) satisfies AgentChange;
    const subagentExtension = createSubagentExtension(workerSettings);
    const registry = createRegistry();
    registry.install(toolsExtension);
    registry.install(subagentExtension);

    const harness = await Harness.open(
        await openNodeSqliteStorage(options.storagePath),
        {
            models: options.models,
            registry,
            // Messages queued behind a failed run get theirs, as after an answer.
            settings: { afterFailedRun: "continue" },
            onReport: (report) => log.error("durable report", { report }),
        },
        CHORD,
    );

    // A failed session never recovers by itself; exit so the supervisor restarts us.
    void harness.closed.then((end) => {
        if (end.kind !== "failed") {
            return;
        }
        log.error("durable storage failed; exiting", { error: end.error });
        setTimeout(() => process.exit(1), 100);
    });

    /** What a chat and its workers share. The gateway's model has more fields than are stored. */
    const agentSettings = () =>
        ({
            model: { provider: currentModel.provider, modelId: currentModel.modelId },
            cwd: sandbox.root,
            maxTurns: options.maxTurns,
        }) satisfies AgentChange;

    /** Conversations keep the settings they were created with; bring them up to date after a config change. */
    async function syncAgent(conversation: Conversation, to: Address): Promise<void> {
        const instructions = options.instructions(to.service, await memoryForPrompt(to));
        await conversation.configure({ ...agentSettings(), instructions }, CHORD);
    }

    /** Workers copy the chat's settings once, when spawned; keep them current afterwards. */
    async function syncWorkers(conversation: Conversation): Promise<void> {
        const workers = await conversation.commit((tx) => subagentsOf(tx, conversation.id), CHORD);
        for (const [name, id] of workers) {
            const worker = await harness.conversation(id, CHORD);
            await worker?.configure({ ...agentSettings(), ...workerSettings(name) }, CHORD);
        }
    }

    /** The chat's oldest open request among the inputs of the run in flight. */
    function runningRequest(conversationId: ConversationId, live: LiveState | undefined): string | undefined {
        for (const [id, request] of requests.get(conversationId) ?? []) {
            if (live?.run?.inputs.includes(id)) {
                return request;
            }
        }
        return undefined;
    }

    /** Forward finished answers to the chat, from the last one delivered, and record each delivery. */
    async function deliverAnswers(conversation: Conversation, to: Address): Promise<void> {
        let delivered = (await harness.snapshot(Delivery, conversation.id, CHORD))?.delivered ?? 0;
        markForwarded(conversation.id, delivered);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- entry ids are numbers in order; this is the next one
        const watch = await conversation.watch(CHORD, { from: (delivered + 1) as EntryId });

        const forward = async (view: typeof watch.value): Promise<void> => {
            try {
                await forwardNew(view);
            } finally {
                // Even after a failure: nothing may wait for these entries forever.
                markForwarded(conversation.id, view.entries.at(-1)?.id ?? 0);
            }
        };
        /** Entries that left the watch's window before they were looked at, as behind a slow send. */
        const missed = async function* (view: typeof watch.value): AsyncGenerator<EntryRecord> {
            const { before } = view;
            if (before === undefined || before <= delivered) {
                return;
            }
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
            const query = { minEntryId: (delivered + 1) as EntryId, maxEntryId: before, order: "ascending" } as const;
            let page = await conversation.entries(query, 100, undefined, CHORD);
            yield* page.items;
            while (page.next !== undefined) {
                page = await conversation.entries(query, 100, page.next, CHORD);
                yield* page.items;
            }
        };
        const forwardNew = async (view: typeof watch.value): Promise<void> => {
            for await (const entry of missed(view)) {
                await forwardEntry(entry);
            }
            for (const entry of view.entries) {
                await forwardEntry(entry);
            }
        };
        const forwardEntry = async (entry: EntryRecord): Promise<void> => {
            // What is not sent before closing is sent by the next process.
            if (entry.id <= delivered || closing) {
                return;
            }
            delivered = entry.id;
            const text = answerText(entry);
            if (entry.kind !== "pi.assistant" || !text || callsTools(entry) || wasCutOff(entry)) {
                return;
            }
            const answer = sendAnswer(entry.id, text);
            sending.add(answer);
            await answer.finally(() => sending.delete(answer));
        };
        const sendAnswer = async (answer: EntryId, text: string): Promise<void> => {
            const request = await requestOf(conversation.id, answer);
            const sent = await send(to, { kind: "text", text, ...(request === undefined ? null : { request }) });
            // Not reaching the service may pass: leave the answer to be sent again after a restart.
            if (sent.isErr() && sent.error.reason === "failed") {
                return;
            }
            await conversation.commit(async (tx) => {
                const doc = await tx.doc(Delivery, conversation.id);
                doc.delivered = Math.max(doc.delivered, answer);
            }, CHORD);
        };

        /** What the chat was last shown of an unfinished answer. */
        let shown = "";
        const forwardPartial = async (live: LiveState | undefined): Promise<void> => {
            const text = partialText(live);
            const over = live?.run === undefined;
            // Between two model turns there is nothing new to show, but the run goes on.
            if (text === shown || (text === "" && !over)) {
                return;
            }
            shown = text;
            const request = runningRequest(conversation.id, live);
            await send(to, { kind: "partial", text, ...(request === undefined ? null : { request }) });
        };

        /** Inputs the chat did not send now: scheduled ones, workers' reports, and those of an earlier process. */
        const others = new Set<SubmissionId>();
        const followOthers = (live: LiveState | undefined): void => {
            const inputs = [...(live?.run?.inputs ?? []), ...(live?.runFailure?.inputs ?? [])];
            for (const id of inputs) {
                if (!others.has(id) && requests.get(conversation.id)?.has(id) !== true) {
                    others.add(id);
                    void settle(to, conversation.id, id);
                }
            }
        };
        const live: LiveState | undefined = watch.value.docs["pi.live"];
        // The last process told the chat about this one.
        for (const id of live?.runFailure?.inputs ?? []) {
            others.add(id);
        }
        followOthers(live);

        // The watch reports changes only: an answer the last process stored but never sent is
        // already in the first view. Sending it must not hold up startup, only later answers.
        let backlog: Promise<void> | undefined = forward(watch.value)
            .catch((error: unknown) => log.error("could not deliver earlier answers", { to, error }))
            .finally(() => (backlog = undefined));
        watch.start(async (call) => {
            if (call.kind === "value") {
                followOthers(call.value.docs["pi.live"]);
            }
            if (backlog) {
                await backlog;
            }
            if (call.kind === "value") {
                await forward(call.value);
                await forwardPartial(call.value.docs["pi.live"]);
            }
        });
    }

    async function attach(conversation: Conversation, to: Address): Promise<Conversation> {
        addresses.set(conversation.id, to);
        await syncAgent(conversation, to);
        await syncWorkers(conversation);
        await deliverAnswers(conversation, to);
        return conversation;
    }

    /** The chat's conversation, created and mapped in one commit the first time the chat speaks. */
    async function openOrCreate(to: Address): Promise<Conversation> {
        const key = addressKey(to);
        const id = await harness.commit(async (tx) => {
            const chats = await tx.doc(Chats);
            const known = chats.conversations[key];
            if (known !== undefined) {
                return known;
            }
            const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
            chats.conversations[key] = created.id;
            return created.id;
        }, CHORD);
        const conversation = await harness.conversation(id, CHORD);
        if (!conversation) {
            throw new Error(`conversation ${id} for ${key} is missing`);
        }
        return attach(conversation, to);
    }

    /** One open per chat, even when messages race in before the first open finishes. */
    function conversationFor(to: Address): Promise<Conversation> {
        const key = addressKey(to);
        let conversation = conversations.get(key);
        if (!conversation) {
            conversation = openOrCreate(to);
            conversations.set(key, conversation);
            conversation.catch(() => conversations.delete(key));
        }
        return conversation;
    }

    /** Wait until an input is settled; tell the log and the chat when its run failed. */
    async function settle(
        to: Address,
        conversationId: ConversationId,
        id: SubmissionId,
        request?: string,
    ): Promise<void> {
        const own = request === undefined ? null : { request };
        /** A message of the chat can be seen here before `prompt` has noted it as a request, which then reports it. */
        const isReported = () => request === undefined && requests.get(conversationId)?.has(id) === true;
        try {
            const settled = await (await harness.submission(id, CHORD))?.wait(CHORD);
            if (!settled || isReported()) {
                return;
            }
            // The chat is not idle, nor the request over, before its answer is out.
            if (settled.status === "done" && settled.answer !== undefined) {
                await untilForwarded(conversationId, settled.answer);
            }
            if (request !== undefined && settled.status === "unanswered" && settled.reason === "aborted" && !closing) {
                await send(to, { kind: "status", status: "stopped", request });
            }
            const failure = failureText(settled);
            if (failure) {
                log.warn("run ended without an answer", { to, reason: settled.reason, detail: settled.detail });
                await send(to, { kind: "text", text: failure, ...own });
            }
        } catch (error) {
            if (closing || isReported()) {
                return;
            }
            log.error("run crashed", { to, error });
            await send(to, { kind: "text", text: "That run crashed. Check the logs.", ...own });
        }
    }

    /** Follow a request of the chat to its end; after the last open one the chat is idle. */
    async function track(to: Address, conversationId: ConversationId, id: SubmissionId, request: string) {
        await settle(to, conversationId, id, request);
        const open = requests.get(conversationId);
        open?.delete(id);
        if (!open?.size && !closing) {
            await send(to, { kind: "status", status: "idle" });
        }
    }

    // Reattach every known chat, then let work the last process left run again.
    const known = await harness.commit(async (tx) => Object.entries((await tx.doc(Chats)).conversations), CHORD);
    for (const [key, id] of known) {
        const to = parseAddressKey(key);
        const conversation = to && (await harness.conversation(id, CHORD));
        if (to && conversation) {
            conversations.set(key, attach(conversation, to));
        }
    }
    await Promise.all(conversations.values());
    harness.resume();
    log.info("durable runtime ready", { chats: conversations.size });

    return {
        async prompt(from, text, requestId, attachments = [], { steer = false, author } = {}) {
            const stored = await intake(sandbox, text, attachments, images);
            if (stored.isErr()) {
                return stored;
            }
            const message = attributed(stored.value.text, author);
            const said = timeZone ? `[sent: ${localTime(Date.now(), timeZone)}]\n\n${message}` : message;
            const shown = stored.value.images;
            const content = shown.length === 0 ? said : [{ type: "text" as const, text: said }, ...shown];
            const conversation = await conversationFor(from);
            await syncAgent(conversation, from);
            const admitted = await conversation.commit(async (tx) => {
                const busy = (await tx.doc(LiveDoc, conversation.id)).run !== undefined;
                const id = await conversation.submit(tx, {
                    type: "input",
                    content,
                    requestId,
                    whenBusy: steer ? "steer" : "followUp",
                });
                return { busy, id };
            }, CHORD);

            const open = requests.get(conversation.id) ?? new Map<SubmissionId, string>();
            requests.set(conversation.id, open.set(admitted.id, requestId));
            const steered = admitted.busy && steer;
            await send(from, {
                kind: "status",
                status: steered ? "steered" : admitted.busy ? "queued" : "working",
                request: requestId,
            });
            void track(from, conversation.id, admitted.id, requestId);
            return Result.ok(undefined);
        },

        async reset(chat) {
            const conversation = await conversationFor(chat);
            const live = await harness.snapshot(LiveDoc, conversation.id, CHORD);
            await conversation.reset(undefined, CHORD);
            return { afterRun: live?.run !== undefined };
        },

        async stop(chat) {
            const conversation = await conversationFor(chat);
            const busy = await conversation.commit(async (tx) => {
                const ids = [conversation.id, ...(await subagentsOf(tx, conversation.id)).map(([, id]) => id)];
                const running: Array<ConversationId> = [];
                for (const id of ids) {
                    if ((await tx.doc(LiveDoc, id)).run !== undefined) {
                        running.push(id);
                    }
                }
                return running;
            }, CHORD);
            // The chat first, or a stopped worker's silence could be taken up by the run it reports to.
            for (const id of busy) {
                await (await harness.conversation(id, CHORD))?.abort(CHORD);
            }
            return busy.length > 0;
        },

        async setModel(model) {
            currentModel = model;
            await Promise.all(
                [...conversations.values()].map(async (pending) => {
                    const conversation = await pending;
                    const to = addresses.get(conversation.id);
                    if (to !== undefined) {
                        await syncAgent(conversation, to);
                    }
                    await syncWorkers(conversation);
                }),
            );
        },

        async schedules(chat) {
            const conversation = await conversationFor(chat);
            return scheduleInfos((await harness.snapshot(Schedules, conversation.id, CHORD))?.items ?? {});
        },

        async cancelSchedule(chat, name) {
            const conversation = await conversationFor(chat);
            return conversation.commit((tx) => removeSchedule(tx, conversation.id, name), CHORD);
        },

        async close() {
            closing = true;
            await Promise.race([Promise.allSettled(sending), Bun.sleep(CLOSE_GRACE_MS)]);
            await harness.close(CHORD);
        },
    };
}
