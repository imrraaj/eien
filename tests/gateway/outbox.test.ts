import { describe, expect, test } from "bun:test";
import { Result } from "better-result";
import type { OutboundMessage, OutputService } from "../../packages/core/src/index.ts";
import { createOutbox, scrubDashes } from "../../packages/gateway/src/outbox.ts";

function recorder(name: string) {
    const sent: Array<[string, OutboundMessage]> = [];
    const service: OutputService = {
        name,
        send: async (chat, message) => {
            sent.push([chat, message]);
            return Result.ok(undefined);
        },
    };
    return { service, sent };
}

describe("scrubDashes", () => {
    test("replaces em dashes and spaced en dashes", () => {
        expect(scrubDashes("done — tests pass")).toBe("done, tests pass");
        expect(scrubDashes("a—b")).toBe("a, b");
        expect(scrubDashes("left – right")).toBe("left, right");
    });

    test("turns a dash that opens a line or fills a table cell into a hyphen", () => {
        expect(scrubDashes("Items:\n— one\n— two — three")).toBe("Items:\n- one\n- two, three");
        expect(scrubDashes("> quote\n\n— Einstein")).toBe("> quote\n\n- Einstein");
        expect(scrubDashes("> — nested")).toBe("> - nested");
        expect(scrubDashes("| a | — | – | b |")).toBe("| a | - | - | b |");
        // The text after inline code is not the start of a line.
        expect(scrubDashes("`x` — y")).toBe("`x`, y");
    });

    test("leaves code alone", () => {
        const block = "```py\nprint('a — b')\n```";
        expect(scrubDashes(`x — y\n${block}\nx — y`)).toBe(`x, y\n${block}\nx, y`);
        expect(scrubDashes("run `a — b` — now")).toBe("run `a — b`, now");
        expect(scrubDashes("```\nopen — block")).toBe("```\nopen — block");
        expect(scrubDashes("a lone ` tick — here")).toBe("a lone ` tick, here");
    });

    test("keeps the structure around a dash that opens an item, a heading or a cell", () => {
        expect(scrubDashes("- — x\n1. — y\n# — z")).toBe("- x\n1. y\n# z");
        expect(scrubDashes("| — none | **—** |")).toBe("| - none | **-** |");
    });

    test("leaves quoted, listed, indented and two-line code alone, and URLs", () => {
        for (const text of [
            "> ```\n> print('a — b')\n> ```",
            "- ```\n  a — b\n  ```",
            "Run:\n\n    a — b\n    c — d\n",
            "see `a —\nb`",
            "[x](https://e.com/A—B) <https://e.com/A—B> https://e.com/A—B",
        ]) {
            expect(scrubDashes(text)).toBe(text);
        }
        expect(scrubDashes("> ```\n> a — b\n> ```\nx — y")).toBe("> ```\n> a — b\n> ```\nx, y");
        expect(scrubDashes("```a — b``` — c")).toBe("```a — b```, c");
        expect(scrubDashes("- a\n\n    - b — c")).toBe("- a\n\n    - b, c");
    });

    test("a dash between numbers is a range or a minus", () => {
        expect(scrubDashes("9:00 – 17:00, 9 AM – 5 PM, 3—5, $10 – $20")).toBe("9:00–17:00, 9 AM–5 PM, 3–5, $10–$20");
        expect(scrubDashes("5 – 3 = 2")).toBe("5–3 = 2");
        expect(scrubDashes("shipped in 2024 — 5 bugs left")).toBe("shipped in 2024, 5 bugs left");
    });

    test("takes no time over long runs of one character", () => {
        const started = performance.now();
        scrubDashes(`a${" ".repeat(32_000)}b\na${"`".repeat(32_000)}b`);
        expect(performance.now() - started).toBeLessThan(200);
    });

    test("keeps ranges and hyphens", () => {
        expect(scrubDashes("pages 3–5, well-known")).toBe("pages 3–5, well-known");
    });
});

describe("createOutbox", () => {
    test("routes by service and scrubs text and captions", async () => {
        const telegram = recorder("telegram");
        const web = recorder("web");
        const outbox = createOutbox([telegram.service, web.service]);

        await outbox.send({ service: "web", chat: "1" }, { kind: "text", text: "hi — there" });
        await outbox.send(
            { service: "telegram", chat: "2" },
            { kind: "file", localPath: "/tmp/x", name: "x", size: 1, caption: "a — b" },
        );

        expect(web.sent).toEqual([["1", { kind: "text", text: "hi, there" }]]);
        expect(telegram.sent[0]?.[1]).toMatchObject({ kind: "file", caption: "a, b" });
    });

    test("asks the service who reads a chat, and how to write for it", () => {
        const service: OutputService = {
            ...recorder("telegram").service,
            promptHint: "HINT",
            isShared: (chat) => chat === "-5",
        };
        const outbox = createOutbox([service]);
        expect(outbox.isShared({ service: "telegram", chat: "-5" })).toBe(true);
        expect(outbox.isShared({ service: "telegram", chat: "5" })).toBe(false);
        expect(outbox.promptHint("telegram")).toBe("HINT");
    });

    test("rejects unknown services", async () => {
        const sent = await createOutbox([recorder("web").service]).send(
            { service: "telegram", chat: "1" },
            { kind: "text", text: "x" },
        );
        expect(sent.isErr() && sent.error.reason).toBe("no_service");
    });
});
