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

    test("omits a missing username", () => {
        expect(authorFrom({ id: 7, first_name: "Grace" })).toEqual({ id: "7", name: "Grace" });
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
    test("prefers the user over the chat", () => {
        expect(senderOf({ from: { id: 1, first_name: "Ada" }, sender_chat: { id: 2, title: "Channel" } })).toEqual({
            id: "1",
            name: "Ada",
        });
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
