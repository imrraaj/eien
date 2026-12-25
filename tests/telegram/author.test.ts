import { describe, expect, test } from "bun:test";
import { authorFrom, senderOf } from "../../packages/telegram/src/author.ts";

describe("authorFrom", () => {
    test("keeps both names and the username", () => {
        expect(authorFrom({ id: 42, first_name: "Ada", last_name: "Lovelace", username: "ada" })).toEqual({
            id: "42",
            name: "Ada Lovelace",
            username: "ada",
        });
    });

    test("falls back to the username and then the id", () => {
        expect(authorFrom({ id: 8, first_name: "", username: "anon" })).toEqual({
            id: "8",
            name: "anon",
            username: "anon",
        });
        expect(authorFrom({ id: 9, first_name: "" })).toEqual({ id: "9", name: "9" });
    });
});

describe("senderOf", () => {
    test("uses the user who wrote it", () => {
        expect(senderOf({ from: { id: 1, first_name: "Ada" } })).toEqual({ id: "1", name: "Ada" });
    });

    test("prefers the chat, next to which Telegram puts a stand-in user", () => {
        const from = { id: 1_087_968_824, first_name: "Group", username: "GroupAnonymousBot" };
        expect(senderOf({ from, sender_chat: { id: -2, title: "Friends" } })).toEqual({ id: "-2", name: "Friends" });
    });

    test("uses the chat for channel posts", () => {
        expect(senderOf({ sender_chat: { id: 2, title: "Channel", username: "chan" } })).toEqual({
            id: "2",
            name: "Channel",
            username: "chan",
        });
    });

    test("is undefined without a sender", () => {
        expect(senderOf({})).toBeUndefined();
    });
});
