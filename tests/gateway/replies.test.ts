import { describe, expect, test } from "bun:test";
import { factsReply, helpReply, literal, scheduleNamed, schedulesReply } from "../../packages/gateway/src/replies.ts";
import { plainText, toRichMessages } from "../../packages/telegram/src/markdown.ts";

/** What the reader sees: every block's type and the text of its cells. */
function seen(markdown: string): Array<unknown> {
    return toRichMessages(markdown)
        .flat()
        .map((block) =>
            block.type === "table"
                ? block.cells.map((row) => row.map((cell) => plainText([{ type: "paragraph", text: cell.text ?? "" }])))
                : plainText([block]),
        );
}

const now = Date.parse("2026-12-24T10:00:00Z");

describe("schedulesReply", () => {
    test("says so when there are none", () => {
        expect(schedulesReply([], now, "UTC")).toBe("No schedules.");
    });

    test("lists one-time schedules, soonest first, without a column for repeats", () => {
        const items = [
            { name: "later", prompt: "p", nextAt: Date.parse("2027-12-01T04:31:00Z") },
            { name: "watch_pre|order", prompt: "p", nextAt: Date.parse("2027-01-01T04:31:00Z") },
        ];
        expect(seen(schedulesReply(items, now, "Asia/Kolkata"))).toEqual([
            [
                ["Name", "Next"],
                ["watch_pre|order", "Fri 1 Jan, 10:01\nin 7d 19h"],
                ["later", "Wed, 1 Dec 2027, 10:01\nin 341d 19h"],
            ],
            "Times are in Asia/Kolkata. Cancel one with /unschedule and its name.",
        ]);
    });

    test("says in words how a schedule repeats", () => {
        const items = [
            { name: "a", prompt: "p", nextAt: now - 1, cron: "0 9 * * 1-5" },
            { name: "b", prompt: "p", nextAt: now + 60_000, everyMs: 900_000 },
            { name: "c", prompt: "p", nextAt: now + 120_000 },
        ];
        const [table] = seen(schedulesReply(items, now, "UTC"));
        expect(table).toEqual([
            ["Name", "Next", "Repeats"],
            ["a", "Thu 24 Dec, 09:59\ndue now", "At 09:00, Monday through Friday"],
            ["b", "Thu 24 Dec, 10:01\nin 1m", "every 15m"],
            ["c", "Thu 24 Dec, 10:02\nin 2m", "once"],
        ]);
    });
});

test("a schedule is found by its name, also as the bot shows it", () => {
    const items = ["daily — report", "two  spaces", "daily, report 2"].map((name) => ({
        name,
        prompt: "p",
        nextAt: 0,
    }));
    expect(scheduleNamed(items, "daily — report")).toBe("daily — report");
    expect(scheduleNamed(items, "daily, report")).toBe("daily — report");
    expect(scheduleNamed(items, "two spaces")).toBe("two  spaces");
    expect(scheduleNamed(items, "daily, report 2")).toBe("daily, report 2");
    expect(scheduleNamed(items, "daily")).toBeUndefined();
});

test("help and status are tables", () => {
    const commands = [
        { name: "stop", description: "stop" },
        { name: "unschedule", usage: "<name>", description: "cancel one (* is no wildcard)" },
    ];
    expect(seen(helpReply(commands))[1]).toEqual([
        ["Command", "What it does"],
        ["/stop", "stop"],
        ["/unschedule <name>", "cancel one (* is no wildcard)"],
    ]);
    expect(seen(factsReply({ Model: "a/b_c_d:free", "Steps per run": 100 }))).toEqual([
        [
            ["Setting", "Value"],
            ["Model", "a/b_c_d:free"],
            ["Steps per run", "100"],
        ],
    ]);
});

test("literal text is shown as it is", () => {
    const text = String.raw`**a** _b_ <c> [d](https://e.f) \ | ~g~ & #h 1. i www.j.kl m@n.op`;
    expect(seen(literal(text))).toEqual([text]);
});
