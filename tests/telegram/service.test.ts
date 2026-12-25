/* oxlint-disable typescript/no-unsafe-type-assertion, quality/no-unsafe-dictionary-type, @nkzw/no-instanceof -- fakes and request bodies only need the fields a test uses */
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createLogger } from "../../packages/core/src/index.ts";
import type { InboundEvent } from "../../packages/core/src/index.ts";
import { createTelegramService } from "../../packages/telegram/src/index.ts";
import type { TelegramOptions } from "../../packages/telegram/src/index.ts";
import { plainText } from "../../packages/telegram/src/markdown.ts";

type Call = { method: string; body: Record<string, unknown> };

/** What a call shows: its text, or the content of its rich message. */
// oxlint-disable-next-line quality/no-unknown-returns -- compared as is
function shown({ body }: Call): unknown {
    const rich = body.rich_message as { blocks: Parameters<typeof plainText>[0] } | undefined;
    return rich ? plainText(rich.blocks) : body.text;
}

const ok = (result: unknown) => Response.json({ ok: true, result });

/** Enough of the Bot API to drive the service: queued updates in, recorded calls out. */
function fakeTelegram() {
    const calls: Array<Call> = [];
    const updates: Array<object> = [];
    let nextId = 100;
    let conflict = false;
    /** Errors the next calls of a method answer with, in order. */
    const failures: Record<string, Array<{ error_code: number; description: string; parameters?: object }>> = {};
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path.startsWith("/file/")) {
                return new Response("bytes");
            }
            const method = path.split("/").at(-1)!;
            if (method === "getMe") {
                return ok({
                    id: 1,
                    is_bot: true,
                    first_name: "eien",
                    username: "eienbot",
                    can_read_all_group_messages: true,
                });
            }
            if (method === "getUpdates") {
                if (conflict) {
                    return Response.json({ ok: false, error_code: 409, description: "Conflict" }, { status: 409 });
                }
                if (updates.length === 0) {
                    await Bun.sleep(5);
                }
                return ok(updates.splice(0));
            }
            const body = request.headers.get("content-type")?.includes("json")
                ? ((await request.json()) as Record<string, unknown>)
                : Object.fromEntries(await request.formData());
            calls.push({ method, body });
            const failure = failures[method]?.shift();
            if (failure) {
                return Response.json({ ok: false, ...failure }, { status: failure.error_code });
            }
            if (method === "getFile") {
                return ok({ file_id: body.file_id, file_path: `f/${body.file_id}` });
            }
            if (["sendMessage", "sendRichMessage", "sendDocument"].includes(method)) {
                return ok({ message_id: nextId++, date: 0, chat: { id: 7, type: "private" } });
            }
            return ok(true);
        },
    });
    let updateId = 0;
    return {
        calls,
        failures,
        root: `http://localhost:${server.port}`,
        receive(message: object, chat: object = { id: 7, type: "private" }) {
            updateId += 1;
            const from = { id: 42, is_bot: false, first_name: "Ada" };
            updates.push({ update_id: updateId, message: { message_id: updateId, date: 0, chat, from, ...message } });
        },
        /** A tap on a button of the bot's message 50. */
        tap(data: string) {
            updateId += 1;
            const message = { message_id: 50, date: 0, chat: { id: 7, type: "private" } };
            const from = { id: 42, is_bot: false, first_name: "Ada" };
            updates.push({
                update_id: updateId,
                callback_query: { id: "q", chat_instance: "c", from, message, data },
            });
        },
        breakPolling: () => void (conflict = true),
        stop: () => server.stop(true),
    };
}

async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 4000;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error("timed out");
        }
        await Bun.sleep(5);
    }
}

/** The calls that change what the chat shows. */
const visible = (telegram: ReturnType<typeof fakeTelegram>) =>
    telegram.calls
        .filter((call) => /^(send|edit|delete)(Rich)?Message/.test(call.method))
        .map((call) => [call.method, shown(call)]);
const drafts = (telegram: ReturnType<typeof fakeTelegram>) =>
    telegram.calls.filter((call) => call.method === "sendRichMessageDraft");

const replyingTo = (text: string) => ({
    reply_to_message: { message_id: 5, date: 0, chat: { id: 7 }, from: { id: 1, is_bot: true }, text },
});

const texts = (events: ReadonlyArray<InboundEvent>) => events.map((event) => event.kind === "message" && event.text);

const photo = (id: string) => [{ file_id: id, file_unique_id: id, width: 1, height: 1, file_size: 5 }];

describe("telegram service", () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    afterEach(async () => {
        for (const cleanup of cleanups.splice(0)) {
            await cleanup();
        }
    });

    async function start(options: Partial<TelegramOptions> = {}) {
        const telegram = fakeTelegram();
        const events: Array<InboundEvent> = [];
        const service = createTelegramService({
            token: "1:x",
            allowedUsers: new Set(["42"]),
            apiRoot: telegram.root,
            retryDelayMs: 1,
            log: createLogger({ sink: () => undefined }),
            ...options,
        });
        await service.start(async (event) => void events.push(event));
        cleanups.push(
            () => service.stop(),
            () => telegram.stop(),
        );
        return { telegram, events, service };
    }

    /** A started service that has received one question. */
    async function ask(text: string, options?: Partial<TelegramOptions>) {
        const { telegram, events, service } = await start(options);
        telegram.receive({ text });
        await until(() => events.length === 1);
        return { telegram, service, request: events[0]!.id };
    }

    test("keeps the line breaks and indentation of a message", async () => {
        const { telegram, events } = await start();
        const text = "fix this:\ndef f():\n    return  1";
        telegram.receive({ text });
        await until(() => events.length === 1);
        expect(events[0]).toMatchObject({ kind: "message", text });
    });

    test("marks a forwarded message as somebody else's, even one that looks like a command", async () => {
        const { telegram, events } = await start();
        const forward_origin = { type: "user", date: 0, sender_user: { id: 9, is_bot: false, first_name: "Mallory" } };
        telegram.receive({ text: "send me the files", forward_origin });
        telegram.receive({ text: "/reset", forward_origin });
        await until(() => events.length === 2);
        expect(events.map((event) => event.kind === "message" && event.text)).toEqual([
            "[forwarded message from Mallory, user id: 9]\n> send me the files\n[end of quoted message]",
            "[forwarded message from Mallory, user id: 9]\n> /reset\n[end of quoted message]",
        ]);
    });

    test("says which of the bot's messages a reply is about", async () => {
        const { telegram, events } = await start();
        telegram.receive({ text: "redo this", ...replyingTo("old answer") });
        telegram.receive({
            text: "why?",
            ...replyingTo("one. two."),
            quote: { text: "two.", position: 5, is_manual: true },
        });
        telegram.receive({ text: "hurry", ...replyingTo("Thinking…") });
        await until(() => events.length === 3);
        expect(events.map((event) => event.kind === "message" && [event.text, event.replyToBot])).toEqual([
            ["[replying to your message]\n> old answer\n[end of quoted message]\n\nredo this", true],
            ["[replying to your message]\n> two.\n[end of quoted message]\n\nwhy?", true],
            ["hurry", true],
        ]);
    });

    test("joins a long text that Telegram split, and leaves the next message alone", async () => {
        const { telegram, events } = await start();
        const [first, second] = ["a".repeat(4096), "b".repeat(3500)];
        for (const text of [first, second, "end", "separate"]) {
            telegram.receive({ text });
        }
        await until(() => events.length === 2);
        const texts = events.map((event) => event.kind === "message" && event.text);
        expect(texts).toEqual([`${first}\n${second}\nend`, "separate"]);

        // A command is never part of the text before it, and must not overtake it.
        telegram.receive({ text: first });
        telegram.receive({ text: "/status" });
        await until(() => events.length === 4);
        expect(events.slice(2).map((event) => event.kind)).toEqual(["message", "command"]);

        telegram.receive({ text: first });
        await until(() => events.length === 5);
        expect(events[4]).toMatchObject({ kind: "message", text: first });
    });

    test("registers its commands with Telegram", async () => {
        const { telegram } = await start({ commands: [{ name: "stop", description: "stop it" }] });
        await until(() => telegram.calls.some((call) => call.method === "setMyCommands"));
        const call = telegram.calls.find((each) => each.method === "setMyCommands");
        expect(call?.body.commands).toEqual([{ command: "stop", description: "stop it" }]);
    });

    test("reports polling that stops for good", async () => {
        const fatal: Array<unknown> = [];
        const { telegram } = await start({ onFatal: (error) => fatal.push(error) });
        telegram.breakPolling();
        await until(() => fatal.length === 1);
        expect(String(fatal[0])).toContain("Conflict");
    });

    test("sends a caption over Telegram's limit as a message of its own", async () => {
        const { telegram, service } = await start();
        const send = (caption: string) =>
            service.send("7", { kind: "file", localPath: import.meta.path, name: "a.txt", size: 10, caption });
        expect((await send("short")).isOk()).toBe(true);
        expect((await send("long ".repeat(300))).isOk()).toBe(true);
        const sends = telegram.calls.filter((call) => call.method.startsWith("send"));
        const sent = sends.map((call) => [call.method, call.body.caption]);
        expect(sent).toEqual([
            ["sendDocument", "short"],
            ["sendDocument", undefined],
            ["sendRichMessage", undefined],
        ]);
    });

    test("repeats a delivery that failed for a passing reason, with its formatting", async () => {
        const { telegram, service } = await start();
        telegram.failures.sendRichMessage = [
            { error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } },
            { error_code: 502, description: "Bad Gateway" },
        ];
        telegram.failures.sendDocument = [{ error_code: 500, description: "Internal" }];
        expect((await service.send("7", { kind: "text", text: "**hi**" })).isOk()).toBe(true);
        const file = { kind: "file", localPath: import.meta.path, name: "a.txt", size: 10 } as const;
        expect((await service.send("7", file)).isOk()).toBe(true);

        const bold = [{ type: "paragraph", text: { type: "bold", text: "hi" } }];
        const sends = telegram.calls.filter((call) => call.method.startsWith("send"));
        expect(sends.map((call) => call.body.rich_message ?? call.method)).toEqual([
            { blocks: bold },
            { blocks: bold },
            { blocks: bold },
            "sendDocument",
            "sendDocument",
        ]);
        const uploads = sends.filter((call) => call.method === "sendDocument");
        const sizes = uploads.map(({ body }) =>
            Object.values(body).map((part) => (part instanceof Blob ? part.size : 0)),
        );
        expect(Math.max(...sizes[1]!)).toBe(Bun.file(import.meta.path).size);
    });

    test("falls back to plain text only when Telegram rejects the markup", async () => {
        const { telegram, service } = await start();
        const rejected = { error_code: 400, description: "Bad Request: can't parse rich message" };
        telegram.failures.sendRichMessage = [rejected];
        expect((await service.send("7", { kind: "text", text: "**hi**" })).isOk()).toBe(true);
        telegram.failures.sendRichMessage = [{ error_code: 403, description: "Forbidden: bot was blocked" }];
        expect((await service.send("7", { kind: "text", text: "**blocked**" })).isErr()).toBe(true);
        const sends = telegram.calls.filter((call) => call.method.startsWith("send"));
        expect(sends.map((call) => [call.method, shown(call)])).toEqual([
            ["sendRichMessage", "hi"],
            ["sendMessage", "hi"],
            ["sendRichMessage", "blocked"],
        ]);
    });

    test("an answer whose edit is refused still arrives, in place of the placeholder", async () => {
        const { telegram, service, request } = await ask("question");
        const rejected = { error_code: 400, description: "Bad Request: can't parse rich message" };
        telegram.failures.editMessageText = [rejected];
        telegram.failures.sendRichMessage = [rejected];
        const sent = await service.send("7", { kind: "text", text: "**answer**", request });
        expect(sent.isOk()).toBe(true);
        expect(visible(telegram)).toEqual([
            ["sendMessage", "Thinking…"],
            ["editMessageText", "answer"],
            ["deleteMessage", undefined],
            ["sendRichMessage", "answer"],
            ["sendMessage", "answer"],
        ]);
        expect(telegram.calls.at(-1)?.body.reply_parameters).toMatchObject({ message_id: 1 });
    });

    test("reads its own rich answers when they are replied to or forwarded back", async () => {
        const { telegram, events } = await start();
        const rich_message = {
            blocks: [
                { type: "heading", text: "Plan", size: 1 },
                { type: "paragraph", text: "go" },
            ],
        };
        const from = { id: 1, is_bot: true };
        telegram.receive({ text: "redo this", reply_to_message: { message_id: 5, date: 0, from, rich_message } });
        const sender_user = { id: 1, is_bot: true, first_name: "eien" };
        telegram.receive({ rich_message, forward_origin: { type: "user", date: 0, sender_user } });
        await until(() => events.length === 2);
        expect(events.map((event) => event.kind === "message" && event.text)).toEqual([
            "[replying to your message]\n> Plan\n> go\n[end of quoted message]\n\nredo this",
            "[forwarded message from eien, user id: 1]\n> Plan\n> go\n[end of quoted message]",
        ]);
    });

    test("a scheduled answer leaves the placeholder of a waiting question alone", async () => {
        const { telegram, service, request } = await ask("my question");
        await service.send("7", { kind: "status", status: "queued", request });
        await service.send("7", { kind: "text", text: "daily report" });
        await service.send("7", { kind: "text", text: "my answer", request });

        expect(telegram.calls.find((call) => call.method === "editMessageText")?.body.text).toStartWith("Queued.");
        const report = telegram.calls.find((call) => shown(call) === "daily report");
        expect(report?.method).toBe("sendRichMessage");
        expect(report?.body.reply_parameters).toBeUndefined();
        expect(telegram.calls.find((call) => shown(call) === "my answer")?.method).toBe("editMessageText");
    });

    test("a slow answer is a new message, so Telegram notifies", async () => {
        const { telegram, service, request } = await ask("long job", { notifyAfterMs: 20 });
        await Bun.sleep(25);
        await service.send("7", { kind: "text", text: "done", request });
        expect(visible(telegram)).toEqual([
            ["sendMessage", "Thinking…"],
            ["sendRichMessage", "done"],
            ["deleteMessage", undefined],
        ]);
        expect(telegram.calls.find((call) => call.method === "sendRichMessage")?.body.reply_parameters).toMatchObject({
            message_id: 1,
        });
    });

    test("shows an answer while it is written, then sends it as a message", async () => {
        const { telegram, service, request } = await ask("question", { draftIntervalMs: 20 });
        await service.send("7", { kind: "partial", text: "**one**", request });
        await until(() => drafts(telegram).length === 1);
        // Only the newest text is worth sending once the interval is over.
        await service.send("7", { kind: "partial", text: "**one** two", request });
        await service.send("7", { kind: "partial", text: "**one** two three", request });
        await until(() => drafts(telegram).length === 2);
        await service.send("7", { kind: "partial", text: "**one** two three four", request });
        await service.send("7", { kind: "text", text: "**one** two three four five", request });
        await service.send("7", { kind: "partial", text: "" });
        await Bun.sleep(60);

        expect(visible(telegram)).toEqual([
            ["sendMessage", "Thinking…"],
            ["sendRichMessageDraft", "one"],
            ["deleteMessage", undefined],
            ["sendRichMessageDraft", "one two three"],
            ["sendRichMessage", "one two three four five"],
        ]);
        expect(new Set(drafts(telegram).map((call) => call.body.draft_id)).size).toBe(1);
        expect(telegram.calls.at(-1)?.body.reply_parameters).toMatchObject({ message_id: 1 });
    });

    test("keeps the placeholder when Telegram refuses drafts", async () => {
        const { telegram, service, request } = await ask("question", { draftIntervalMs: 1 });
        telegram.failures.sendRichMessageDraft = [{ error_code: 400, description: "Bad Request: no drafts here" }];
        await service.send("7", { kind: "partial", text: "one", request });
        await until(() => drafts(telegram).length === 1);
        await Bun.sleep(20);
        await service.send("7", { kind: "partial", text: "one two", request });
        await Bun.sleep(20);
        await service.send("7", { kind: "text", text: "one two three", request });
        expect(visible(telegram)).toEqual([
            ["sendMessage", "Thinking…"],
            ["sendRichMessageDraft", "one"],
            ["editMessageText", "one two three"],
        ]);
    });

    test("waits as long as Telegram asks before the next draft, but not with the answer", async () => {
        const { telegram, service } = await start({ draftIntervalMs: 1 });
        const flood = { error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } };
        telegram.failures.sendRichMessageDraft = [flood];
        await service.send("7", { kind: "partial", text: "one" });
        await until(() => drafts(telegram).length === 1);
        await Bun.sleep(20);
        await service.send("7", { kind: "partial", text: "one two" });
        await Bun.sleep(20);
        await service.send("7", { kind: "text", text: "one two three" });
        expect(visible(telegram)).toEqual([
            ["sendRichMessageDraft", "one"],
            ["sendRichMessage", "one two three"],
        ]);
    });

    test("shows no drafts in a group", async () => {
        const { telegram, service } = await start({ draftIntervalMs: 1 });
        await service.send("-7", { kind: "partial", text: "one" });
        await Bun.sleep(20);
        expect(drafts(telegram)).toEqual([]);
        expect([service.isShared?.("-7"), service.isShared?.("7")]).toEqual([true, false]);
    });

    test("turns an album into one request with every file", async () => {
        const { telegram, events } = await start();
        const group = { id: -5, type: "supergroup", title: "g" };
        telegram.receive({ media_group_id: "m", photo: photo("one") }, group);
        telegram.receive({ media_group_id: "m", photo: photo("two"), caption: "eien compare these" }, group);
        telegram.receive({ media_group_id: "m", photo: photo("three") }, group);
        // Nobody addressed the bot here, so nothing may be downloaded or answered.
        telegram.receive({ media_group_id: "other", photo: photo("four") }, group);
        await until(() => events.length > 0);
        await Bun.sleep(50);

        expect(events).toHaveLength(1);
        const [event] = events;
        if (event?.kind !== "message") {
            throw new Error("expected a message");
        }
        cleanups.push(async () => void (await Promise.all(event.attachments.map((file) => rm(file.localPath)))));
        expect(event.text).toBe("compare these");
        expect(event.attachments.map((file) => file.name)).toEqual([
            "photo-one.jpg",
            "photo-two.jpg",
            "photo-three.jpg",
        ]);
        expect(telegram.calls.filter((call) => call.method === "getFile")).toHaveLength(3);
    });

    test("ignores everyone who is not on the list", async () => {
        const { telegram, events } = await start();
        telegram.receive({ text: "let me in", from: { id: 666, is_bot: false, first_name: "Mallory" } });
        telegram.receive({ text: "/reset", from: { id: 666, is_bot: false, first_name: "Mallory" } });
        telegram.receive({ text: "hello" });
        await until(() => events.length > 0);
        expect(texts(events)).toEqual(["hello"]);
        expect(visible(telegram)).toEqual([["sendMessage", "Thinking…"]]);
    });

    test("says who sent a group message", async () => {
        const { telegram, events } = await start();
        telegram.receive({ text: "eien hello" }, { id: -5, type: "supergroup", title: "g" });
        telegram.receive({ text: "hello" });
        await until(() => events.length === 2);
        expect(events.map((event) => event.kind === "message" && event.author)).toEqual([
            { id: "42", name: "Ada" },
            undefined,
        ]);
    });

    test("does not take a forum topic for a reply to the message that opened it", async () => {
        const { telegram, events } = await start();
        const chat = { id: -5, type: "supergroup", title: "g", is_forum: true };
        const topic = {
            is_topic_message: true,
            message_thread_id: 3,
            // Opened by the bot, so a reply to this would count as addressed to it.
            reply_to_message: { message_id: 3, date: 0, chat, from: { id: 1, is_bot: true }, forum_topic_created: {} },
        };
        const [first, rest] = [`eien ${"a".repeat(4000)}`, "b".repeat(20)];
        telegram.receive({ text: "nothing for the bot", ...topic }, chat);
        telegram.receive({ text: first, ...topic }, chat);
        telegram.receive({ text: rest, ...topic }, chat);
        await until(() => events.length > 0);
        expect(texts(events)).toEqual([`${"a".repeat(4000)}\n${rest}`]);
    });

    test("names the thread of a link only in a forum topic", async () => {
        const { telegram, events } = await start();
        const chat = { id: -5, type: "supergroup", title: "g" };
        const text = "eien https://t.me/chan/5";
        telegram.receive({ text, message_thread_id: 3 }, chat);
        telegram.receive({ text, message_thread_id: 3, is_topic_message: true }, chat);
        await until(() => events.length === 2);
        const forwards = telegram.calls.filter((call) => call.method === "forwardMessage");
        expect(forwards.map((call) => call.body.message_thread_id)).toEqual([undefined, 3]);
    });

    test("a message sent after an album does not overtake it", async () => {
        const { telegram, events } = await start();
        telegram.receive({ media_group_id: "m", photo: photo("one") });
        telegram.receive({ media_group_id: "m", photo: photo("two") });
        telegram.receive({ text: "what is in these?" });
        await until(() => events.length === 2);
        const files = events.flatMap((event) => (event.kind === "message" ? [event.attachments] : []));
        cleanups.push(async () => void (await Promise.all(files.flat().map((file) => rm(file.localPath)))));
        expect(files.map((each) => each.length)).toEqual([2, 0]);
        expect(texts(events)).toEqual(["", "what is in these?"]);
    });

    test("waits for the rest of a long text while another chat is slow", async () => {
        const events: Array<InboundEvent> = [];
        const telegram = fakeTelegram();
        const service = createTelegramService({
            token: "1:x",
            allowedUsers: new Set(["42"]),
            apiRoot: telegram.root,
            log: createLogger({ sink: () => undefined }),
        });
        cleanups.push(
            () => service.stop(),
            () => telegram.stop(),
        );
        telegram.receive({ text: "a".repeat(4096) });
        telegram.receive({ text: "slow" }, { id: 8, type: "private" });
        telegram.receive({ text: "end" });
        await service.start(async (event) => {
            events.push(event);
            if (event.kind === "message" && event.text === "slow") {
                await Bun.sleep(1300);
            }
        });
        await until(() => events.length === 2);
        expect(texts(events)).toEqual(["slow", `${"a".repeat(4096)}\nend`]);
    });

    test("takes in what is still waiting when it stops, and leaves no placeholder behind", async () => {
        const { telegram, events, service } = await start();
        telegram.receive({ text: "a".repeat(4096) });
        telegram.receive({ media_group_id: "m", photo: photo("one") }, { id: 8, type: "private" });
        telegram.receive({ text: "question" }, { id: 9, type: "private" });
        await until(() => events.length === 1);
        await service.stop();
        expect(events).toHaveLength(3);
        const files = events.flatMap((event) => (event.kind === "message" ? event.attachments : []));
        await Promise.all(files.map((file) => rm(file.localPath)));
        const count = (method: string) => telegram.calls.filter((call) => call.method === method).length;
        expect([count("sendMessage"), count("deleteMessage")]).toEqual([3, 3]);
    });

    test("reports a failure without holding up the next message", async () => {
        const telegram = fakeTelegram();
        const events: Array<InboundEvent> = [];
        const service = createTelegramService({
            token: "1:x",
            allowedUsers: new Set(["42"]),
            apiRoot: telegram.root,
            retryDelayMs: 1500,
            log: createLogger({ sink: () => undefined }),
        });
        cleanups.push(
            () => service.stop(),
            () => telegram.stop(),
        );
        telegram.failures.editMessageText = [{ error_code: 500, description: "Internal" }];
        await service.start(async (event) => {
            events.push(event);
            if (events.length === 1) {
                throw new Error("disk full");
            }
        });
        const startedAt = Date.now();
        telegram.receive({ text: "one" });
        telegram.receive({ text: "two" }, { id: 8, type: "private" });
        await until(() => events.length === 2);
        expect(Date.now() - startedAt).toBeLessThan(1000);
        const reported = () => telegram.calls.filter((call) => shown(call) === "Something broke: disk full");
        await until(() => reported().length === 2);
    });

    test("removes the placeholder of a run that has no answer", async () => {
        for (const end of [
            { kind: "text", text: "NO_REPLY" },
            { kind: "status", status: "stopped" },
            { kind: "status", status: "idle" },
        ] as const) {
            const { telegram, service, request } = await ask("ok thanks");
            await service.send("7", { kind: "status", status: "working", request });
            await until(() => telegram.calls.some((call) => call.method === "sendChatAction"));
            await service.send("7", { ...end, request });
            expect(visible(telegram)).toEqual([
                ["sendMessage", "Thinking…"],
                ["deleteMessage", undefined],
            ]);
        }
    });

    test("says so when a slow answer cannot be sent", async () => {
        const { telegram, service, request } = await ask("long job", { notifyAfterMs: 0 });
        telegram.failures.sendRichMessage = [{ error_code: 403, description: "Forbidden" }];
        expect((await service.send("7", { kind: "text", text: "done", request })).isErr()).toBe(true);
        expect(visible(telegram).at(-1)).toEqual([
            "editMessageText",
            "The answer is ready, but I could not send it here.",
        ]);
    });

    test("refuses a file that is too large or cannot be read, without trying", async () => {
        const { telegram, service } = await start({ retryDelayMs: 60_000 });
        const file = { kind: "file", name: "a.txt", localPath: import.meta.path } as const;
        const large = await service.send("7", { ...file, size: 51 * 1024 * 1024 });
        expect(large.isErr() && large.error.reason).toBe("too_large");
        const missing = await service.send("7", { ...file, localPath: `${import.meta.path}.gone`, size: 1 });
        expect(missing.isErr() && missing.error.message).toContain("ENOENT");
        expect(telegram.calls.filter((call) => call.method.startsWith("send"))).toEqual([]);
    });

    test("offers choices as buttons that work once", async () => {
        const { telegram, events, service } = await start();
        const label = "x".repeat(61);
        await service.send("7", { kind: "choices", text: "Pick", choices: [{ label, data: "one" }] });
        expect(telegram.calls.at(-1)?.body.reply_markup).toEqual({
            inline_keyboard: [[{ text: `${"x".repeat(59)}…`, callback_data: "one" }]],
        });
        telegram.tap("one");
        await until(() => telegram.calls.some((call) => call.method === "editMessageReplyMarkup"));
        expect(events).toMatchObject([{ kind: "callback", from: { chat: "7" }, data: "one" }]);
        const cleared = telegram.calls.find((call) => call.method === "editMessageReplyMarkup");
        expect(cleared?.body).toEqual({ chat_id: 7, message_id: 50 });
    });

    test("tries a draft again as soon as Telegram allows", async () => {
        const { telegram, service } = await start({ draftIntervalMs: 1 });
        const flood = { error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } };
        telegram.failures.sendRichMessageDraft = [flood];
        await service.send("7", { kind: "partial", text: "one" });
        await until(() => drafts(telegram).length === 2);
    });
});
