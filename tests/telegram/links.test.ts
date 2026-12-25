/* oxlint-disable typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions -- fakes and request bodies only need the fields a test uses */
import { GrammyError } from "grammy";
import type { Api } from "grammy";
import { describe, expect, test } from "bun:test";
import { messageLinks, readLinkedMessage } from "../../packages/telegram/src/links.ts";

describe("messageLinks", () => {
    test("parses a public channel post link", () => {
        expect(messageLinks("eien https://t.me/y22_trades/3067 summarize this")).toEqual([
            { raw: "https://t.me/y22_trades/3067", chat: "@y22_trades", messageId: 3067 },
        ]);
    });

    test("uses the last segment of a forum topic link", () => {
        expect(messageLinks("https://t.me/groupchat/12/3067")).toEqual([
            { raw: "https://t.me/groupchat/12/3067", chat: "@groupchat", messageId: 3067 },
        ]);
    });

    test("keeps the query on the raw link but not on the id", () => {
        expect(messageLinks("https://t.me/y22_trades/3067?single")).toEqual([
            { raw: "https://t.me/y22_trades/3067?single", chat: "@y22_trades", messageId: 3067 },
        ]);
    });

    test("accepts telegram.me links", () => {
        expect(messageLinks("https://telegram.me/y22_trades/10")).toEqual([
            { raw: "https://telegram.me/y22_trades/10", chat: "@y22_trades", messageId: 10 },
        ]);
    });

    test("ignores chat links without a message id", () => {
        expect(messageLinks("https://t.me/y22_trades and https://t.me/c/2325165654/456")).toEqual([
            { raw: "https://t.me/c/2325165654/456", chat: "-1002325165654", messageId: 456 },
        ]);
    });

    test("ignores links that are not to a message", () => {
        for (const link of ["c/123", "addlist/1AbCdEf", "joinchat/5xYz", "chan/5/x"]) {
            expect(messageLinks(`https://t.me/${link}`)).toEqual([]);
        }
    });

    test("leaves the punctuation after a link in the text", () => {
        const links = messageLinks("(see https://t.me/chan/5?single), then https://t.me/chan/6.");
        expect(links.map(({ raw }) => raw)).toEqual(["https://t.me/chan/5?single", "https://t.me/chan/6"]);
    });
});

function apiFor(message: unknown, forwardError?: Error) {
    const calls: Array<string> = [];
    const api = {
        forwardMessage: async (into: string, from: string, id: number) => {
            calls.push(`forward ${into} ${from} ${id}`);
            if (forwardError) {
                throw forwardError;
            }
            return message;
        },
        deleteMessage: async (into: string, id: number) => {
            calls.push(`delete ${into} ${id}`);
            return true;
        },
    };
    return { api: api as unknown as Api, calls };
}

describe("readLinkedMessage", () => {
    const link = { raw: "https://t.me/chan/5", chat: "@chan", messageId: 5 };

    test("forwards, captures the channel post, and deletes the copy", async () => {
        const { api, calls } = apiFor({
            message_id: 77,
            text: "the post",
            forward_origin: {
                type: "channel",
                date: 1,
                chat: { id: -100, title: "Chan", username: "chan" },
                message_id: 5,
            },
        });
        const read = (await readLinkedMessage(api, link, "42", "token", undefined)).unwrap();
        expect(read.text).toBe("the post");
        expect(read.author).toEqual({ id: "-100", name: "Chan", username: "chan" });
        expect(calls).toEqual(["forward 42 @chan 5", "delete 42 77"]);
    });

    test("reports a refused forward", async () => {
        const { api } = apiFor(
            undefined,
            new GrammyError(
                "no",
                { ok: false, error_code: 400, description: "not found" } as never,
                "forwardMessage",
                {},
            ),
        );
        const read = await readLinkedMessage(api, link, "42", "token", undefined);
        expect(read.isErr() && read.error.message).toBe("could not forward it here: not found");
    });

    test("does not pass off a post as the comment a link points at", async () => {
        const { api, calls } = apiFor({ message_id: 77, text: "the post" });
        const [comment] = messageLinks("https://t.me/chan/5?comment=77");
        const read = await readLinkedMessage(api, comment!, "42", "token", undefined);
        expect(read.isErr() && read.error.message).toContain("comment");
        expect(calls).toEqual([]);
    });
});
