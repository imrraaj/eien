/**
 * Convert model markdown into Telegram rich messages.
 *
 * `marked` parses; the tokens become typed blocks rather than markup, so nothing the model
 * writes can turn into a button, an image Telegram fetches, or a formula.
 */

import type {
    InputRichMessageWithoutUpload,
    RichBlock,
    RichBlockListItem,
    RichBlockTableCell,
    RichText,
} from "grammy/types";
import { Marked } from "marked";
import type { MarkedToken, Token, Tokens } from "marked";
import { splitMessage } from "./text.ts";

/** Telegram allows 32768 characters and 500 blocks in one rich message; stay a little below. */
const MAX_CHARS = 32_000;
const MAX_BLOCKS = 450;
const MAX_TABLE_COLUMNS = 20;
const HEADING_SIZES = [1, 2, 3, 4, 5, 6] as const;

/** A block that uploads nothing, so it can be sent in a draft too. */
export type TextBlock = NonNullable<InputRichMessageWithoutUpload["blocks"]>[number];
type TextListItem = Extract<TextBlock, { type: "list" }>["items"][number];

const markdown = new Marked({ gfm: true });

/** The named character references a model is likely to write. */
const ENTITIES = new Map(
    Object.entries({
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
        nbsp: "\u00a0",
        copy: "©",
        reg: "®",
        trade: "™",
        hellip: "…",
        mdash: "—",
        ndash: "–",
        lsquo: "‘",
        rsquo: "’",
        ldquo: "“",
        rdquo: "”",
        laquo: "«",
        raquo: "»",
        bull: "•",
        middot: "·",
        deg: "°",
        plusmn: "±",
        times: "×",
        divide: "÷",
        minus: "−",
        ne: "≠",
        le: "≤",
        ge: "≥",
        asymp: "≈",
        infin: "∞",
        larr: "←",
        uarr: "↑",
        rarr: "→",
        darr: "↓",
        harr: "↔",
        check: "✓",
        euro: "€",
        pound: "£",
        yen: "¥",
        cent: "¢",
        sect: "§",
        para: "¶",
        frac12: "½",
        frac14: "¼",
        frac34: "¾",
    }),
);

/** Resolve character references, which marked leaves to the browser. Not for code, where they are literal. */
function decoded(text: string): string {
    return text.replaceAll(
        /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z][a-z\d]*));/gi,
        (reference, decimal?: string, hex?: string, name?: string) => {
            if (name !== undefined) {
                return ENTITIES.get(name) ?? reference;
            }
            const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
            const valid = code > 0 && code <= 0x10_ff_ff && !(code >= 0xd8_00 && code <= 0xdf_ff);
            return valid ? String.fromCodePoint(code) : reference;
        },
    );
}

function link(target: string, text: RichText): RichText {
    const href = decoded(target);
    if (/^(https?|tg):\/\//i.test(href)) {
        return { type: "url", text, url: href };
    }
    if (/^mailto:/i.test(href)) {
        return { type: "email_address", text, email_address: href.slice("mailto:".length) };
    }
    return text;
}

/** `Token` also admits tokens of marked extensions, as `any`. None are installed. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
const builtIn = (tokens: ReadonlyArray<Token>) => tokens as ReadonlyArray<MarkedToken>;

function inlineToken(token: MarkedToken): RichText {
    switch (token.type) {
        case "strong":
            return { type: "bold", text: inline(token.tokens) };
        case "em":
            return { type: "italic", text: inline(token.tokens) };
        case "del":
            return { type: "strikethrough", text: inline(token.tokens) };
        case "codespan":
            return { type: "code", text: token.text };
        case "link":
            return link(token.href, inline(token.tokens));
        case "image":
            return link(token.href, decoded(token.text || token.href));
        case "br":
            return "\n";
        case "checkbox":
            return "";
        case "html":
            // The only line break a table cell can have.
            return /^<br\s*\/?>$/i.test(token.text) ? "\n" : token.text;
        default:
            return "tokens" in token && token.tokens
                ? inline(token.tokens)
                : decoded("text" in token ? token.text : token.raw);
    }
}

const joined = (parts: Array<RichText>): RichText => (parts.length > 1 ? parts : (parts[0] ?? ""));

function inline(tokens: ReadonlyArray<Token> = []): RichText {
    const parts: Array<RichText> = [];
    for (const token of builtIn(tokens)) {
        const part = inlineToken(token);
        const last = parts.at(-1);
        if (typeof part === "string" && typeof last === "string") {
            parts[parts.length - 1] = last + part;
        } else if (part !== "") {
            parts.push(part);
        }
    }
    return joined(parts);
}

function pre(text: string, lang = ""): TextBlock {
    const language = lang.replaceAll(/[^\w+-]/g, "").slice(0, 32);
    return { type: "pre", text: text.trimEnd(), ...(language ? { language } : null) };
}

const tableCell = ({ tokens, align, header: isHeader }: Tokens.TableCell): RichBlockTableCell => ({
    // A cell without text would not be drawn at all.
    text: inline(tokens) || "\u00a0",
    align: align ?? "left",
    valign: "top",
    ...(isHeader ? { is_header: true } : null),
});

function table({ header, rows, raw }: Tokens.Table): TextBlock {
    if (header.length > MAX_TABLE_COLUMNS) {
        return pre(raw);
    }
    return { type: "table", is_bordered: true, cells: [header, ...rows].map((row) => row.map(tableCell)) };
}

function listItem(item: Tokens.ListItem, value: number | undefined): TextListItem {
    return {
        blocks: toBlocks(item.tokens),
        ...(value === undefined ? null : { value, type: "1" as const }),
        ...(item.task ? { has_checkbox: true } : null),
        ...(item.checked ? { is_checked: true } : null),
    };
}

function toBlock(token: MarkedToken): Array<TextBlock> {
    switch (token.type) {
        case "space":
        case "checkbox":
            return [];
        case "def":
            // Not a link but a footnote, if the label says so: "[^1]: Reuters".
            return token.tag.startsWith("^") ? [{ type: "paragraph", text: token.raw.trim() }] : [];
        case "hr":
            return [{ type: "divider" }];
        case "heading":
            return [{ type: "heading", text: inline(token.tokens), size: HEADING_SIZES[token.depth - 1] ?? 6 }];
        case "code":
            return [pre(token.text, token.lang)];
        case "blockquote":
            return [{ type: "blockquote", blocks: toBlocks(token.tokens ?? []) }];
        case "table":
            return [table(token)];
        case "list": {
            const { items, ordered, start } = token;
            const first = typeof start === "number" ? start : 1;
            const valueOf = (index: number) => (ordered ? first + index : undefined);
            return [{ type: "list", items: items.map((item, index) => listItem(item, valueOf(index))) }];
        }
        default: {
            const drawn = inlineToken(token);
            const text = typeof drawn === "string" ? drawn.trim() : drawn;
            return text === "" ? [] : [{ type: "paragraph", text }];
        }
    }
}

function toBlocks(tokens: ReadonlyArray<Token>): Array<TextBlock> {
    return builtIn(tokens).flatMap(toBlock);
}

const bare = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "");

/** The words of a rich text; a link keeps its target unless the label already shows it. */
function plainInline(text: RichText): string {
    if (typeof text === "string") {
        return text;
    }
    if (Array.isArray(text)) {
        return text.map(plainInline).join("");
    }
    switch (text.type) {
        case "url": {
            const label = plainInline(text.text);
            return bare(label) === bare(text.url) ? label : `${label} (${text.url})`;
        }
        case "mathematical_expression":
            return text.expression;
        case "custom_emoji":
            return text.alternative_text;
        case "button":
            return plainInline(text.button.text);
        case "anchor":
            return "";
        default:
            return plainInline(text.text);
    }
}

function plainItem(item: TextListItem | RichBlockListItem): string {
    const marker = item.has_checkbox
        ? item.is_checked
            ? "☑"
            : "☐"
        : item.value === undefined
          ? "•"
          : `${item.value}.`;
    return `${marker} ${plainText(item.blocks).replaceAll("\n", "\n  ")}`;
}

function plainBlock(block: TextBlock | RichBlock): string {
    switch (block.type) {
        case "divider":
            return "──────────";
        case "mathematical_expression":
            return block.expression;
        case "list":
            return [...block.items].map(plainItem).join("\n");
        case "table":
            return block.cells.map((row) => row.map((cell) => plainInline(cell.text ?? "")).join(" | ")).join("\n");
        case "blockquote":
            return plainText(block.blocks);
        case "details":
            return `${plainInline(block.summary)}\n${plainText(block.blocks)}`;
        default:
            if ("text" in block) {
                return plainInline(block.text);
            }
            return "caption" in block && block.caption && typeof block.caption === "object" && "text" in block.caption
                ? plainInline(block.caption.text)
                : "";
    }
}

/** Readable text of a rich message: for one we received, or when Telegram refuses one we wrote. */
export function plainText(blocks: ReadonlyArray<TextBlock | RichBlock>): string {
    return blocks.flatMap((block) => plainBlock(block) || []).join("\n");
}

/** Blocks as Telegram counts them: nested ones, list items, and table rows included. */
function countBlocks(blocks: ReadonlyArray<TextBlock>): number {
    return blocks.reduce((sum, block) => {
        if (block.type === "table") {
            return sum + 1 + block.cells.length;
        }
        if (block.type === "blockquote") {
            return sum + 1 + countBlocks(block.blocks);
        }
        if (block.type !== "list") {
            return sum + 1;
        }
        return sum + 1 + block.items.reduce((items, item) => items + 1 + countBlocks(item.blocks), 0);
    }, 0);
}

/** How much of one message the blocks take up; over 1 does not fit. */
function share(blocks: ReadonlyArray<TextBlock>): number {
    return Math.max((plainText(blocks).length + 1) / MAX_CHARS, countBlocks(blocks) / MAX_BLOCKS);
}

/** Cut a rich text at a line or word boundary, after at most `room` characters. Formatting goes on after the cut. */
function cut(text: RichText, room: number): [head: RichText, tail: RichText] {
    const length = plainInline(text).length;
    if (length <= room) {
        return [text, ""];
    }
    if (room < 1) {
        return ["", text];
    }
    if (typeof text === "string") {
        // Halfway through a message a long word moves to the next one instead.
        if (room < MAX_CHARS - 1 && !/[ \n]/.test(text.slice(0, room + 1))) {
            return ["", text];
        }
        const [head = ""] = splitMessage(text, room);
        return [head, text.slice(head.length).replace(/^[ \n]/, "")];
    }
    if (Array.isArray(text)) {
        const head: Array<RichText> = [];
        let left = room;
        for (const [index, part] of text.entries()) {
            const [fits, rest] = cut(part, left);
            if (fits !== "") {
                head.push(fits);
            }
            if (rest !== "") {
                return [joined(head), joined([rest, ...text.slice(index + 1)])];
            }
            left -= plainInline(part).length;
        }
        return [text, ""];
    }
    if (!("text" in text)) {
        return ["", text];
    }
    // What is shown besides the words, such as the target of a link.
    const extra = length - plainInline(text.text).length;
    const [head, tail] = cut(text.text, room - extra);
    return [head === "" ? "" : { ...text, text: head }, tail === "" ? "" : { ...text, text: tail }];
}

/** A rich text in pieces that each fit one message. */
function fitText(text: RichText): Array<RichText> {
    const pieces: Array<RichText> = [];
    let rest = text;
    while (plainInline(rest).length >= MAX_CHARS) {
        const [head, tail] = cut(rest, MAX_CHARS - 1);
        if (head === "") {
            // One endless word inside formatting: only the word can be kept.
            return [...pieces, ...splitMessage(plainInline(rest), MAX_CHARS - 1)];
        }
        pieces.push(head);
        rest = tail;
    }
    return rest === "" ? pieces : [...pieces, rest];
}

/** Wrap as many parts at a time as fit one message. */
function pack<Part>(parts: ReadonlyArray<Part>, wrap: (parts: Array<Part>) => TextBlock): Array<TextBlock> {
    const measure = (blocks: Array<TextBlock>) => ({ chars: plainText(blocks).length + 1, count: countBlocks(blocks) });
    const empty = measure([wrap([])]);
    const groups: Array<Array<Part>> = [];
    let used = empty;
    for (const part of parts) {
        const alone = measure([wrap([part])]);
        const next = {
            chars: used.chars + alone.chars - empty.chars + 1,
            count: used.count + alone.count - empty.count,
        };
        const last = groups.at(-1);
        if (last && next.chars <= MAX_CHARS && next.count <= MAX_BLOCKS) {
            last.push(part);
            used = next;
        } else {
            groups.push([part]);
            used = alone;
        }
    }
    return groups.map(wrap);
}

/** One block in parts that each fit a message and keep its structure. */
function fitBlock(block: TextBlock): Array<TextBlock> {
    if (share([block]) <= 1) {
        return [block];
    }
    switch (block.type) {
        case "pre":
            return splitMessage(plainInline(block.text), MAX_CHARS - 1).map((text) => ({ ...block, text }));
        case "list": {
            const items = block.items.flatMap((item) =>
                pack(item.blocks.flatMap(fitBlock), (blocks) => ({ type: "list", items: [{ ...item, blocks }] })),
            );
            return pack(
                items.flatMap((part) => (part.type === "list" ? part.items : [])),
                (some) => ({ ...block, items: some }),
            );
        }
        case "blockquote":
            return pack(block.blocks.flatMap(fitBlock), (blocks) => ({ ...block, blocks }));
        case "table": {
            // Every part of a long table repeats its header.
            const [header = [], ...rows] = block.cells;
            const wrap = (some: typeof rows): TextBlock => ({ ...block, cells: [header, ...some] });
            return rows.some((row) => share([wrap([row])]) > 1) || rows.length === 0
                ? fitBlock(pre(plainBlock(block)))
                : pack(rows, wrap);
        }
        case "paragraph":
        case "heading":
            return fitText(block.text).map((text) => ({ ...block, text }));
        default:
            return [block];
    }
}

/** Render markdown and pack its blocks into as few rich messages as possible. */
export function toRichMessages(source: string): Array<Array<TextBlock>> {
    const text = source.replaceAll("\r\n", "\n");
    const drawn = toBlocks(markdown.lexer(text));
    // Markdown that draws nothing, such as a lone link definition, is still an answer.
    const blocks: Array<TextBlock> =
        drawn.length > 0 || !text.trim() ? drawn : [{ type: "paragraph", text: text.trim() }];

    const messages: Array<Array<TextBlock>> = [];
    let used = 0;
    for (const block of blocks.flatMap(fitBlock)) {
        const size = share([block]);
        const last = messages.at(-1);
        if (last && used + size <= 1) {
            last.push(block);
            used += size;
        } else {
            messages.push([block]);
            used = size;
        }
    }
    return messages;
}
