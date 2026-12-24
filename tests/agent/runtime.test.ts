/* oxlint-disable typescript/no-unsafe-type-assertion -- fakes and request bodies only need the fields a test uses */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Result } from "better-result";
import type { Address, OutboundMessage } from "../../packages/core/src/index.ts";
import { createModelsRegistry, createLlm } from "../../packages/llm/src/index.ts";
import type { Sandbox } from "../../packages/sandbox/src/index.ts";
import { createLogger, loadEnv } from "../../packages/core/src/index.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRuntime } from "../../packages/agent/src/runtime.ts";
import type { AgentRuntime } from "../../packages/agent/src/runtime.ts";
import { MemoryStore, memoryPerChat } from "../../packages/agent/src/memory.ts";

const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** OpenAI-compatible endpoint that streams "echo: <last user message>" and records each request. */
function fakeModelServer() {
    const requests: Array<{ model?: string; messages: Array<{ role: string; content: unknown }> }> = [];
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const body = (await request.json()) as (typeof requests)[number];
            requests.push(body);
            const last = [...body.messages].reverse().find((message) => message.role === "user");
            if (JSON.stringify(last?.content).includes("slow question")) {
                await Bun.sleep(200);
            }
            if (last?.content === "write slowly") {
                const words = async function* () {
                    for (const word of ["one", " two", " three"]) {
                        yield chunk({ role: "assistant", content: word }, null);
                        await Bun.sleep(150);
                    }
                    yield `${chunk({}, "stop")}data: [DONE]\n\n`;
                };
                return new Response(words(), { headers: { "content-type": "text/event-stream" } });
            }
            const text = `echo: ${typeof last?.content === "string" ? last.content : JSON.stringify(last?.content)}`;
            const order =
                typeof last?.content !== "string"
                    ? undefined
                    : /(?:^|\n)(spawn|send|remind|note) (\w+)$/.exec(last.content);
            const isFirstTurn = body.messages.at(-1)?.role === "user";
            const toolCall = order &&
                isFirstTurn && {
                    role: "assistant",
                    tool_calls: [
                        {
                            index: 0,
                            id: `call-${requests.length}`,
                            type: "function",
                            function: {
                                name: { remind: "schedule", note: "memory_write" }[order[1] ?? ""] ?? "subagent",
                                arguments:
                                    order[1] === "note"
                                        ? JSON.stringify({ content: order[2] })
                                        : order[1] === "remind"
                                          ? JSON.stringify({ name: order[2], prompt: "drink it", delay: "1s" })
                                          : JSON.stringify({
                                                action: order[1],
                                                name: order[2],
                                                message:
                                                    { slowpoke: "slow question", scribe: "note parrot" }[
                                                        order[2] ?? ""
                                                    ] ?? "worker task",
                                            }),
                            },
                        },
                    ],
                };
            const usage = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "fake", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`;
            return new Response(
                (toolCall
                    ? chunk(toolCall, null) + chunk({}, "tool_calls")
                    : chunk({ role: "assistant", content: text }, null) + chunk({}, "stop")) +
                    usage +
                    "data: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } },
            );
        },
    });
    return { server, requests };
}

const sandbox: Sandbox = {
    driver: "fake",
    name: "fake",
    root: "/work",
    exec: async () => ({ output: "", exitCode: 0, timedOut: false, truncated: false }),
    copyIn: async () => Result.ok(undefined),
    copyOut: async () => Result.ok(undefined),
};

function recordingOutbox() {
    const sent: Array<[Address, OutboundMessage]> = [];
    /** Kept apart: how often an unfinished answer is shown depends on timing. */
    const partials: Array<OutboundMessage> = [];
    const waiters: Array<() => void> = [];
    return {
        sent,
        partials,
        outbox: {
            send: async (to: Address, message: OutboundMessage) => {
                if (message.kind === "partial") {
                    partials.push(message);
                    return Result.ok(undefined);
                }
                sent.push([to, message]);
                for (const wake of waiters.splice(0)) {
                    wake();
                }
                return Result.ok(undefined);
            },
        },
        /** Resolve once a message matching `predicate` has been sent. */
        async until(predicate: (message: OutboundMessage) => boolean): Promise<void> {
            while (!sent.some(([, message]) => predicate(message))) {
                await Promise.race([
                    new Promise<void>((resolve) => {
                        waiters.push(resolve);
                    }),
                    Bun.sleep(5000).then(() => {
                        throw new Error(`timed out; sent: ${JSON.stringify(sent)}`);
                    }),
                ]);
            }
        },
    };
}

describe("agent runtime", () => {
    let dir: string;
    const model = fakeModelServer();
    const chat: Address = { service: "test", chat: "1" };

    beforeAll(async () => {
        dir = await mkdtemp(join(tmpdir(), "eien-runtime-"));
    });
    afterAll(async () => {
        await model.server.stop(true);
        await rm(dir, { recursive: true, force: true });
    });

    const systemPrompt = () => String(model.requests.at(-1)?.messages[0]?.content);

    async function open(
        outbox: ReturnType<typeof recordingOutbox>["outbox"],
        memoryPath?: string,
        storagePath = join(dir, "eien.sqlite"),
        timeZone?: string,
    ): Promise<AgentRuntime> {
        const env = loadEnv({
            LLM_BASE_URL: `http://localhost:${model.server.port}/v1`,
            LLM_API_KEY: "x",
            MODEL_MAIN: "fake",
            MODELS_PATH: join(dir, "models.json"),
        });
        return createAgentRuntime({
            storagePath,
            models: createModelsRegistry(env),
            model: { provider: "eien", modelId: "fake" },
            maxTurns: 5,
            sandbox,
            web: { mcpUrl: "http://localhost:1" },
            outbox,
            memory: memoryPath ? memoryPerChat(memoryPath, (to) => to.chat.startsWith("-")) : undefined,
            instructions: (service, memoryText) =>
                `test prompt for ${service}${memoryText ? `\n\n<memory>${memoryText}</memory>` : ""}`,
            timeZone,
            log: createLogger({ level: (process.env.TEST_LOG as "debug") ?? "error" }),
        });
    }

    test("answers a prompt and brackets it with working and idle", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox);
        await runtime.prompt(chat, "hello", "req-1");
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.close();

        expect(out.sent.map(([, message]) => message)).toEqual([
            { kind: "status", status: "working", request: "req-1" },
            { kind: "text", text: "echo: hello", request: "req-1" },
            { kind: "status", status: "idle" },
        ]);
        expect(model.requests[0]?.messages[0]?.role).toBe("system");
        expect(String(model.requests[0]?.messages[0]?.content)).toContain("test prompt for test");
    });

    test("a restart keeps the chat's conversation and does not resend delivered answers", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox);
        await Bun.sleep(100);
        expect(out.sent).toEqual([]);

        await runtime.prompt(chat, "again", "req-2");
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.close();

        expect(out.sent.filter(([, message]) => message.kind === "text")).toEqual([
            [chat, { kind: "text", text: "echo: again", request: "req-2" }],
        ]);
        const history = model.requests.at(-1)!.messages.map((message) => message.role);
        expect(history).toEqual(["system", "user", "assistant", "user"]);
    });

    test("an answer stored but never sent is delivered after a restart", async () => {
        const path = join(dir, "stranded.sqlite");
        // A send that never settles stands in for a process that died while sending.
        const stuck: Array<OutboundMessage> = [];
        const first = await open(
            {
                send: (_to, message) => {
                    if (message.kind !== "text") {
                        return Promise.resolve(Result.ok(undefined));
                    }
                    stuck.push(message);
                    return new Promise(() => {});
                },
            },
            undefined,
            path,
        );
        await first.prompt(chat, "stranded", "stranded-1");
        while (stuck.length === 0) {
            await Bun.sleep(5);
        }
        // `close` waits for the stuck send, so copy the database instead, as a crash would leave it.
        const copy = join(dir, "stranded-copy.sqlite");
        const db = new Database(path);
        db.run("VACUUM INTO ?", [copy]);
        db.close();

        const out = recordingOutbox();
        const second = await open(out.outbox, undefined, copy);
        await out.until((message) => message.kind === "text" && message.text === "echo: stranded");
        await second.close();
        expect(out.sent.filter(([, message]) => message.kind === "text")).toHaveLength(1);
    });

    test("closing mid-run says nothing, and the next process finishes the run", async () => {
        const path = join(dir, "interrupted.sqlite");
        const before = recordingOutbox();
        const first = await open(before.outbox, undefined, path);
        await first.prompt(chat, "slow question", "slow-1");
        await first.close();
        await Bun.sleep(20);
        expect(before.sent.map(([, message]) => message)).toEqual([
            { kind: "status", status: "working", request: "slow-1" },
        ]);

        const after = recordingOutbox();
        const second = await open(after.outbox, undefined, path);
        await after.until((message) => message.kind === "text" && message.text === "echo: slow question");
        await second.close();
    });

    test("answers name the request they belong to, and a worker's report names none", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "requests.sqlite"));
        await runtime.prompt(chat, "spawn scout", "ask-1");
        await runtime.prompt(chat, "slow question", "ask-2");
        await out.until((message) => message.kind === "text" && message.text.includes("[subagent scout finished]"));
        await out.until((message) => message.kind === "text" && message.text === "echo: slow question");
        await runtime.close();

        const answers = out.sent.flatMap(([, message]) => (message.kind === "text" ? [message] : []));
        expect(answers.find(({ text }) => text === "echo: slow question")?.request).toBe("ask-2");
        expect(answers.find(({ text }) => text.includes("[subagent scout finished]"))?.request).toBeUndefined();
        expect(answers.filter(({ request }) => request === "ask-1")).toHaveLength(1);
    });

    test("stop ends the run and the queue without an answer, and the chat still works", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "stop.sqlite"));
        expect(await runtime.stop(chat)).toBe(false);
        await runtime.prompt(chat, "slow question", "stop-1");
        await runtime.prompt(chat, "queued question", "stop-2");
        expect(await runtime.stop(chat)).toBe(true);
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.prompt(chat, "after", "stop-3");
        await out.until((message) => message.kind === "text");
        await runtime.close();

        const stopped = out.sent.flatMap(([, message]) =>
            message.kind === "status" && message.status === "stopped" ? [message.request] : [],
        );
        expect(stopped.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(["stop-1", "stop-2"]);
        expect(out.sent.flatMap(([, message]) => (message.kind === "text" ? [message.text] : []))).toEqual([
            "echo: after",
        ]);
    });

    test("stop ends a busy subagent, which then reports nothing", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "stop-worker.sqlite"));
        await runtime.prompt(chat, "spawn slowpoke", "stop-worker");
        await out.until((message) => message.kind === "text");
        expect(await runtime.stop(chat)).toBe(true);
        await Bun.sleep(500);
        expect(await runtime.stop(chat)).toBe(false);
        await runtime.close();
        expect(JSON.stringify(out.sent)).not.toContain("[subagent slowpoke");
    });

    test("messages and firing schedules tell the model the local time", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "time.sqlite"), "Asia/Kolkata");
        await runtime.prompt(chat, "remind tea", "time-1");
        await out.until((message) => message.kind === "text" && message.text.includes("drink it"));
        await runtime.close();

        const [answer, reminder] = out.sent.flatMap(([, message]) => (message.kind === "text" ? [message] : []));
        const time = String.raw`\w{3} \d{4}-\d\d-\d\d \d\d:\d\d Asia/Kolkata`;
        expect(answer?.text).toMatch(new RegExp(`^echo: \\[sent: ${time}\\]\n\nremind tea$`));
        expect(reminder?.text).toMatch(new RegExp(`^echo: \\[scheduled task "tea", now: ${time}\\]\n\ndrink it$`));
        expect(reminder?.request).toBeUndefined();
    });

    test("a one-time reminder is stored, fires once, and is gone", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "remind.sqlite"));
        await runtime.prompt(chat, "remind tea", "remind-1");
        await out.until((message) => message.kind === "text");
        expect((await runtime.schedules(chat)).map(({ name, everyMs }) => [name, everyMs])).toEqual([
            ["tea", undefined],
        ]);
        await out.until((message) => message.kind === "text" && message.text.includes("drink it"));
        expect(await runtime.schedules(chat)).toEqual([]);
        await runtime.close();
    });

    test("reset says whether a run has to finish first", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "reset.sqlite"));
        expect(await runtime.reset(chat)).toEqual({ afterRun: false });
        await runtime.prompt(chat, "slow question", "reset-1");
        expect(await runtime.reset(chat)).toEqual({ afterRun: true });
        await out.until((message) => message.kind === "text" && message.text === "echo: slow question");
        await runtime.prompt(chat, "fresh", "reset-2");
        await out.until((message) => message.kind === "text" && message.text === "echo: fresh");
        await runtime.close();
        expect(model.requests.at(-1)?.messages.map((message) => message.role)).toEqual(["system", "user"]);
    });

    test("a repeated request id is admitted once", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox);
        const before = model.requests.length;
        await runtime.prompt(chat, "again", "req-2");
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.close();
        expect(model.requests.length).toBe(before);
    });

    test("setModel points open conversations at the new model", async () => {
        const baseUrl = `http://localhost:${model.server.port}/v1`;
        const path = join(dir, "models-switch.json");
        await writeFile(
            path,
            JSON.stringify({
                selected: "one/fake",
                providers: {
                    one: { baseUrl, apiKey: "x", models: [{ id: "fake" }] },
                    two: { baseUrl, apiKey: "x", models: [{ id: "other" }] },
                },
            }),
        );
        const env = loadEnv({ MODELS_PATH: path, MODEL_SELECTION_PATH: join(dir, "switch-model.json") });
        const llm = createLlm(env);
        const out = recordingOutbox();
        const runtime = await createAgentRuntime({
            storagePath: join(dir, "switch.sqlite"),
            models: llm.models,
            model: llm.selection,
            maxTurns: 5,
            sandbox,
            web: { mcpUrl: "http://localhost:1" },
            outbox: out.outbox,
            instructions: (service) => `test prompt for ${service}`,
            log: createLogger({ level: "error" }),
        });

        await runtime.prompt(chat, "first", "switch-1");
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.setModel({ provider: "two", modelId: "other" });
        await runtime.prompt(chat, "second", "switch-2");
        await out.until((message) => message.kind === "text" && message.text === "echo: second");
        await runtime.close();

        expect(model.requests.at(-1)?.model).toBe("other");
    });

    test("subagents know their environment and follow model switches", async () => {
        const baseUrl = `http://localhost:${model.server.port}/v1`;
        const path = join(dir, "models-workers.json");
        const provider = (id: string) => ({ baseUrl, apiKey: "x", models: [{ id }] });
        await writeFile(path, JSON.stringify({ providers: { one: provider("before"), two: provider("after") } }));
        const llm = createLlm(loadEnv({ MODELS_PATH: path, MODEL_SELECTION_PATH: join(dir, "workers-model.json") }));
        const out = recordingOutbox();
        const runtime = await createAgentRuntime({
            storagePath: join(dir, "workers.sqlite"),
            models: llm.models,
            model: llm.selection,
            maxTurns: 5,
            sandbox,
            web: { mcpUrl: "http://localhost:1" },
            outbox: out.outbox,
            instructions: () => "main prompt",
            workerManual: "the workspace is /work",
            log: createLogger({ level: "error" }),
        });
        const workerRequests = () =>
            model.requests.filter((request) => String(request.messages[0]?.content).includes('subagent "helper"'));

        await runtime.prompt(chat, "spawn helper", "worker-1");
        await out.until((message) => message.kind === "text" && message.text.includes("[subagent helper finished]"));
        expect(workerRequests().at(-1)?.model).toBe("before");
        expect(String(workerRequests()[0]?.messages[0]?.content)).toContain("the workspace is /work");

        await runtime.setModel({ provider: "two", modelId: "after" });
        const before = workerRequests().length;
        await runtime.prompt(chat, "send helper", "worker-2");
        while (workerRequests().length === before) {
            await Bun.sleep(5);
        }
        expect(workerRequests().at(-1)?.model).toBe("after");
        await runtime.close();
    });

    test("injects current memory and refreshes it before the next run", async () => {
        const memoryPath = join(dir, "memory-prompt.md");
        await writeFile(memoryPath, "likes Bun");
        const out = recordingOutbox();
        const runtime = await open(out.outbox, memoryPath);

        await runtime.prompt(chat, "first memory", "memory-1");
        await out.until((message) => message.kind === "text" && message.text === "echo: first memory");
        expect(String(model.requests.at(-1)?.messages[0]?.content)).toContain("likes Bun");

        await writeFile(memoryPath, "likes TypeScript");
        await runtime.prompt(chat, "second memory", "memory-2");
        await out.until((message) => message.kind === "text" && message.text === "echo: second memory");
        const system = String(model.requests.at(-1)?.messages[0]?.content);
        expect(system).toContain("likes TypeScript");
        expect(system).not.toContain("likes Bun");

        await runtime.close();
    });

    test("a group has a memory of its own, which its subagents use too", async () => {
        const memoryPath = join(dir, "private", "memory.md");
        await new MemoryStore(memoryPath).write("private secret");
        const group: Address = { service: "test", chat: "-5" };
        const out = recordingOutbox();
        const runtime = await open(out.outbox, memoryPath, join(dir, "groups.sqlite"));

        await runtime.prompt(group, "note lunch", "group-1");
        await out.until((message) => message.kind === "text" && message.request === "group-1");
        expect(systemPrompt()).not.toContain("private secret");
        await runtime.prompt(group, "spawn scribe", "group-2");
        await out.until((message) => message.kind === "text" && message.text.includes("[subagent scribe finished]"));
        await runtime.prompt(chat, "hello", "private-1");
        await out.until((message) => message.kind === "text" && message.request === "private-1");
        expect(systemPrompt()).toContain("private secret");
        expect(systemPrompt()).not.toContain("lunch");
        await runtime.close();

        expect(await readFile(join(dir, "private", "memory", "test--5.md"), "utf8")).toBe("lunch\nparrot");
        expect(await readFile(memoryPath, "utf8")).toBe("private secret");
    });

    test("shows an answer while it is being written", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, undefined, join(dir, "partial.sqlite"));
        await runtime.prompt(chat, "write slowly", "slow-1");
        await out.until((message) => message.kind === "status" && message.status === "idle");
        await runtime.close();

        expect(out.partials.slice(0, 2)).toEqual([
            { kind: "partial", text: "one", request: "slow-1" },
            { kind: "partial", text: "one two", request: "slow-1" },
        ]);
        expect(out.partials.at(-1)).toMatchObject({ kind: "partial", text: "" });
        expect(out.sent.filter(([, message]) => message.kind === "text")).toEqual([
            [chat, { kind: "text", text: "one two three", request: "slow-1" }],
        ]);
    });

    test("an attached image reaches a model that accepts images, and only such a model", async () => {
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        const baseUrl = `http://localhost:${model.server.port}/v1`;
        const path = join(dir, "models-images.json");
        const models = [{ id: "sees", input: ["text", "image"] }, { id: "blind" }];
        await writeFile(path, JSON.stringify({ providers: { one: { baseUrl, apiKey: "x", models } } }));
        const llm = createLlm(loadEnv({ MODELS_PATH: path, MODEL_SELECTION_PATH: join(dir, "images-model.json") }));
        const out = recordingOutbox();
        const runtime = await createAgentRuntime({
            storagePath: join(dir, "images.sqlite"),
            models: llm.models,
            model: { provider: "one", modelId: "sees" },
            maxTurns: 5,
            sandbox,
            web: { mcpUrl: "http://localhost:1" },
            outbox: out.outbox,
            instructions: () => "prompt",
            log: createLogger({ level: "error" }),
        });
        const localPath = join(dir, "photo.png");
        await writeFile(localPath, Buffer.from(png, "base64"));
        const photo = { localPath, name: "photo.png", mime: "image/png", size: 70 };
        await runtime.prompt(chat, "what is this?", "image-1", [photo]);
        await out.until((message) => message.kind === "text" && message.request === "image-1");
        const user = () => JSON.stringify(model.requests.at(-1)?.messages.find(({ role }) => role === "user")?.content);
        expect(user()).toContain(`data:image/png;base64,${png}`);
        expect(user()).toContain("/work/uploads/");

        await runtime.setModel({ provider: "one", modelId: "blind" });
        await runtime.prompt(chat, "and now?", "image-2");
        await out.until((message) => message.kind === "text" && message.request === "image-2");
        expect(user()).not.toContain(png);
        await runtime.close();
    });

    test("prefixes a shared-chat message with its sender", async () => {
        const out = recordingOutbox();
        const runtime = await open(out.outbox, join(dir, "memory-author.md"));

        await runtime.prompt(chat, "who am I?", "author-1", [], {
            author: { id: "42", name: "Ada Lovelace", username: "ada" },
        });
        await out.until((message) => message.kind === "text" && message.text.includes("who am I?"));
        const user = [...(model.requests.at(-1)?.messages ?? [])].reverse().find((message) => message.role === "user");
        expect(String(user?.content)).toContain("[sender: Ada Lovelace (@ada), user id: 42]");

        await runtime.close();
    });
});
