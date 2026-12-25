import { describe, expect, test } from "bun:test";
import { groupGate, stripMention } from "../../packages/telegram/src/mentions.ts";

const bot = "eienbot";
const botId = 9_250_249_177;
const base = { botUsername: bot, botId, replyToBot: false };

describe("groupGate", () => {
    test("always responds in private chats", () => {
        expect(groupGate({ ...base, isGroup: false, text: "hi" })).toEqual({
            respond: true,
            text: "hi",
        });
    });

    test("responds to an @mention and strips it", () => {
        expect(groupGate({ ...base, isGroup: true, text: "@eienbot price of btc" })).toEqual({
            respond: true,
            text: "price of btc",
        });
    });

    test("responds to a mention by name, which only an entity marks", () => {
        const entities = [{ type: "text_mention", user: { id: botId } }];
        expect(groupGate({ ...base, isGroup: true, text: "you there?", entities }).respond).toBe(true);
        const other = [{ type: "text_mention", user: { id: 5 } }];
        expect(groupGate({ ...base, isGroup: true, text: "you there?", entities: other }).respond).toBe(false);
    });

    test("finds a mention next to a script that is written without spaces", () => {
        expect(groupGate({ ...base, isGroup: true, text: "@eienbot你好" })).toEqual({ respond: true, text: "你好" });
        expect(groupGate({ ...base, isGroup: true, text: "你好@eienbot" }).respond).toBe(true);
    });

    test("does not take a path, a link, or an address for its name", () => {
        const texts = [
            "look at https://github.com/raj/eien/pull/3",
            "ls /work/eien",
            "see eien/src and eien.example.com",
            "mail bob@eienbot.com",
        ];
        for (const text of texts) {
            expect(groupGate({ ...base, isGroup: true, text }).respond).toBe(false);
            expect(groupGate({ ...base, isGroup: true, text: `@eienbot ${text}` })).toEqual({ respond: true, text });
        }
        expect(groupGate({ ...base, isGroup: true, text: "thanks, eien." }).respond).toBe(true);
    });

    test("keeps its name in the sentence when a mention or reply already addressed it", () => {
        const text = "what does eien mean?";
        expect(groupGate({ ...base, isGroup: true, text: `@eienbot ${text}` }).text).toBe(text);
        expect(groupGate({ ...base, isGroup: true, replyToBot: true, text }).text).toBe(text);
    });

    test("leaves a command for another bot alone, even in a reply", () => {
        expect(groupGate({ ...base, isGroup: true, replyToBot: true, text: "/stop@otherbot" }).respond).toBe(false);
    });

    test("mention matching is case-insensitive", () => {
        expect(groupGate({ ...base, isGroup: true, text: "@EienBot hi" }).text).toBe("hi");
    });

    test("responds when replying to the bot", () => {
        expect(groupGate({ ...base, isGroup: true, replyToBot: true, text: "and now?" })).toEqual({
            respond: true,
            text: "and now?",
        });
    });

    test("responds to /cmd@botusername", () => {
        expect(groupGate({ ...base, isGroup: true, text: "/status@eienbot" })).toEqual({
            respond: true,
            text: "/status",
        });
    });

    test("responds to bare commands in groups", () => {
        expect(groupGate({ ...base, isGroup: true, text: "/stop" })).toEqual({
            respond: true,
            text: "/stop",
        });
    });

    test("ignores unaddressed group messages and other bots", () => {
        expect(groupGate({ ...base, isGroup: true, text: "hello everyone" }).respond).toBe(false);
        expect(groupGate({ ...base, isGroup: true, text: "@otherbot hi" }).respond).toBe(false);
        expect(groupGate({ ...base, isGroup: true, text: "/status@otherbot" }).respond).toBe(false);
    });

    test("does not match a longer username", () => {
        expect(groupGate({ ...base, isGroup: true, text: "@eienbot2 hi" }).respond).toBe(false);
    });

    test("responds when named in a group and strips the addressing name", () => {
        expect(groupGate({ ...base, isGroup: true, text: "eienbot price of btc" })).toEqual({
            respond: true,
            text: "price of btc",
        });
        expect(groupGate({ ...base, isGroup: true, text: "hey Eien can you check this" }).text).toBe(
            "hey can you check this",
        );
    });

    test("keeps later occurrences of the name", () => {
        expect(groupGate({ ...base, isGroup: true, text: "eien what is eien" }).text).toBe("what is eien");
    });

    test("only matches the name as a standalone word", () => {
        expect(groupGate({ ...base, isGroup: true, text: "eienbot2 hi" }).respond).toBe(false);
        expect(groupGate({ ...base, isGroup: true, text: "eienish hi" }).respond).toBe(false);
        expect(groupGate({ ...base, isGroup: true, text: "xeien hi" }).respond).toBe(false);
    });

    test("strips a name in private chats too", () => {
        expect(groupGate({ ...base, isGroup: false, text: "eien hello" })).toEqual({
            respond: true,
            text: "hello",
        });
    });

    test("keeps a name that is part of the sentence in private chats", () => {
        const text = "what does eien mean?";
        expect(groupGate({ ...base, isGroup: false, text }).text).toBe(text);
    });

    test("keeps line breaks and indentation", () => {
        const code = "def f():\n    return  1";
        expect(groupGate({ ...base, isGroup: true, text: `@eienbot fix:\n${code}` }).text).toBe(`fix:\n${code}`);
        expect(groupGate({ ...base, isGroup: true, text: `fix this eien\n${code}` }).text).toBe(`fix this\n${code}`);
        expect(groupGate({ ...base, isGroup: true, text: `eien\n${code}` }).text).toBe(code);
    });

    test("leaves command arguments alone", () => {
        for (const isGroup of [true, false]) {
            const text = "/setmodel eien/gpt";
            expect(groupGate({ ...base, isGroup, text }).text).toBe(text);
        }
    });

    test("responds to the bot's own username as a name", () => {
        expect(groupGate({ ...base, botUsername: "eienrobot", isGroup: true, text: "eienrobot hi" })).toEqual({
            respond: true,
            text: "hi",
        });
    });

    test("stripMention removes all occurrences", () => {
        expect(stripMention("@eienbot hi @eienbot there", bot)).toBe("hi there");
    });
});
