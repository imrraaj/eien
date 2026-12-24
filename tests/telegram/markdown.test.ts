import { describe, expect, test } from "bun:test";
import type { RichText } from "grammy/types";
import { plainText, toRichMessages } from "../../packages/telegram/src/markdown.ts";
import type { TextBlock } from "../../packages/telegram/src/markdown.ts";

/** The blocks of an answer that fits one message. */
function blocksOf(source: string): Array<TextBlock> {
    const messages = toRichMessages(source);
    expect(messages).toHaveLength(1);
    return messages[0]!;
}

const paragraph = (text: RichText): Array<TextBlock> => [{ type: "paragraph", text }];

describe("inline markdown", () => {
    test("renders bold, italic, strike, and inline code", () => {
        expect(blocksOf("**a** _b_ ~~c~~ `d < e`")).toEqual(
            paragraph([
                { type: "bold", text: "a" },
                " ",
                { type: "italic", text: "b" },
                " ",
                { type: "strikethrough", text: "c" },
                " ",
                { type: "code", text: "d < e" },
            ]),
        );
    });

    test("keeps html, formulas, and Telegram's own markup as plain words", () => {
        const button = 'press <tg-button type="url">hi</tg-button> & bye';
        for (const text of [button, "$5 and $10", "==a== ||b||", "snake_case_name"]) {
            expect(blocksOf(text)).toEqual(paragraph(text));
        }
    });

    test("links only to safe targets, and never embeds an image", () => {
        const url = { type: "url", text: "docs", url: "https://a_b.com/x" } as const;
        expect(blocksOf("[docs](https://a_b.com/x)")).toEqual(paragraph(url));
        expect(blocksOf("![docs](https://a_b.com/x)")).toEqual(paragraph(url));
        expect(blocksOf("[x](javascript:alert(1))")).toEqual(paragraph("x"));
    });

    test("keeps line breaks", () => {
        expect(blocksOf("one\ntwo")).toEqual(paragraph("one\ntwo"));
    });
});

const row = (cell: string) => `|${`${cell}|`.repeat(21)}`;

describe("blocks", () => {
    test("renders headings, dividers, quotes, and code", () => {
        expect(blocksOf("## Title\n\n---\n\n> quote\n\n```ts\nconst a = 1 < 2;\n```")).toEqual([
            { type: "heading", text: "Title", size: 2 },
            { type: "divider" },
            { type: "blockquote", blocks: paragraph("quote") },
            { type: "pre", text: "const a = 1 < 2;", language: "ts" },
        ]);
    });

    test("renders nested, numbered, and task lists", () => {
        expect(blocksOf("3. x\n   - y\n4. z")).toEqual([
            {
                type: "list",
                items: [
                    {
                        value: 3,
                        type: "1",
                        blocks: [...paragraph("x"), { type: "list", items: [{ blocks: paragraph("y") }] }],
                    },
                    { value: 4, type: "1", blocks: paragraph("z") },
                ],
            },
        ]);
        for (const gap of ["\n", "\n\n"]) {
            expect(blocksOf(`- [ ] a${gap}- [x] b`)).toEqual([
                {
                    type: "list",
                    items: [
                        { blocks: paragraph("a"), has_checkbox: true },
                        { blocks: paragraph("b"), has_checkbox: true, is_checked: true },
                    ],
                },
            ]);
        }
    });

    test("renders tables, and code when there are too many columns", () => {
        expect(blocksOf("| a | b |\n| - | -: |\n| `1` | x<br>y |")).toEqual([
            {
                type: "table",
                is_bordered: true,
                cells: [
                    [
                        { text: "a", is_header: true, align: "left", valign: "top" },
                        { text: "b", is_header: true, align: "right", valign: "top" },
                    ],
                    [
                        { text: { type: "code", text: "1" }, align: "left", valign: "top" },
                        { text: "x\ny", align: "right", valign: "top" },
                    ],
                ],
            },
        ]);
        expect(blocksOf([row("a"), row("-"), row("b")].join("\n"))[0]?.type).toBe("pre");
    });
});

const lines = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, i) => line(i));

const words = (text: string) => text.match(/[a-z]+\d+/g);

describe("splitting", () => {
    test("keeps an answer in one message up to Telegram's limits", () => {
        expect(toRichMessages("word ".repeat(6000))).toHaveLength(1);
        expect(toRichMessages(lines(400, (i) => `row ${i}`).join("\n\n"))).toHaveLength(1);
    });

    test("splits long text, code, and lists without losing any of it", () => {
        const sources = [
            lines(9000, (i) => `word${i}`).join(" "),
            `\`\`\`ts\n${lines(5000, (i) => `line${i};`).join("\n")}\n\`\`\``,
            lines(1000, (i) => `${i + 1}. item${i}`).join("\n"),
            lines(1000, (i) => `para${i}`).join("\n\n"),
        ];
        for (const source of sources) {
            const messages = toRichMessages(source);
            expect(messages.length).toBeGreaterThan(1);
            for (const blocks of messages) {
                expect(plainText(blocks).length).toBeLessThanOrEqual(32_768);
            }
            expect(words(messages.map(plainText).join("\n"))).toEqual(words(source));
        }
        // A list goes on counting in the next message.
        expect(toRichMessages(sources[2]!).map(plainText).join("\n")).toBe(sources[2]!);
    });

    test("repeats the header of a long table", () => {
        const rows = lines(1000, (i) => `| row${i} | ${i} |`).join("\n");
        const messages = toRichMessages(`| name | n |\n| - | - |\n${rows}`);
        expect(messages.length).toBeGreaterThan(1);
        for (const blocks of messages) {
            expect(plainText(blocks)).toStartWith("name | n\n");
        }
        expect(
            messages
                .map(plainText)
                .join("\n")
                .match(/row\d+/g),
        ).toHaveLength(1000);
    });

    test("sends nothing for empty text, and the source when it draws nothing", () => {
        expect(toRichMessages(" \n")).toEqual([]);
        expect(blocksOf("[a]: https://e.com")).toEqual(paragraph("[a]: https://e.com"));
    });
});

test("plainText stays readable without formatting", () => {
    const list = "1. one\n   - [x] two";
    const source = `# T\n**x** [site](https://e.com) https://e.com\n\n${list}\n\n| a | b |\n|-|-|\n| 1 | 2 |`;
    expect(plainText(blocksOf(source))).toBe("T\nx site (https://e.com) https://e.com\n1. one\n  ☑ two\na | b\n1 | 2");
});
