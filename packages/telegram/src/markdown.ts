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

/** Telegram allows 32768 characters and 500 blocks in one rich message; stay a little below. */
const MAX_CHARS = 32_000;
const MAX_BLOCKS = 450;
const MAX_TABLE_COLUMNS = 20;
const HEADING_SIZES = [1, 2, 3, 4, 5, 6] as const;

/** A block that uploads nothing, so it can be sent in a draft too. */
export type TextBlock = NonNullable<InputRichMessageWithoutUpload["blocks"]>[number];
type TextListItem = Extract<TextBlock, { type: "list" }>["items"][number];

const markdown = new Marked({ gfm: true });

function link(href: string, text: RichText): RichText {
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
            return link(token.href, token.text || token.href);
        case "br":
            return "\n";
        case "checkbox":
            return "";
        case "html":
            // The only line break a table cell can have.
            return /^<br\s*\/?>$/i.test(token.text) ? "\n" : token.text;
        default:
            return "tokens" in token && token.tokens ? inline(token.tokens) : "text" in token ? token.text : token.raw;
    }
}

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
    return parts.length > 1 ? parts : (parts[0] ?? "");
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
        case "def":
        case "checkbox":
            return [];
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
            const text = inlineToken(token);
            return text === "" ? [] : [{ type: "paragraph", text: typeof text === "string" ? text.trim() : text }];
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

/** Split text into pieces of at most `max`, preferring line and then word boundaries. */
function pieces(text: string, max: number): Array<string> {
    const out: Array<string> = [];
    let rest = text.trimEnd();
    while (rest.length > max) {
        const at = [rest.lastIndexOf("\n", max), rest.lastIndexOf(" ", max)].find((index) => index > 0);
        out.push(rest.slice(0, at ?? max));
        rest = rest.slice(at === undefined ? max : at + 1);
    }
    if (rest) {
        out.push(rest);
    }
    return out;
}

type Draw = (text: string) => Array<TextBlock>;

/** Draw `text`, splitting it on line or word boundaries until each piece fits one message. */
function fit(text: string, draw: Draw): Array<Array<TextBlock>> {
    const blocks = draw(text);
    const used = share(blocks);
    if (used <= 1 || text.length < 2) {
        return blocks.length > 0 ? [blocks] : [];
    }
    // Always strictly shorter, so this ends.
    const max = Math.max(1, Math.min(text.length - 1, Math.floor(text.length / used)));
    return pieces(text, max).flatMap((piece) => fit(piece, draw));
}

/** One top-level token as groups of blocks that each fit a message. */
function fitToken(token: MarkedToken): Array<Array<TextBlock>> {
    const blocks = toBlock(token);
    if (blocks.length === 0) {
        return [];
    }
    if (share(blocks) <= 1) {
        return [blocks];
    }

    if (token.type === "code") {
        return fit(token.text, (text) => [pre(text, token.lang)]);
    }
    if (token.type === "table") {
        // Every part of a long table repeats its header.
        const [names = "", rule = "", ...rows] = token.raw.trimEnd().split("\n");
        const head = `${names}\n${rule}\n`;
        if (head.length < MAX_CHARS / 2) {
            return fit(rows.join("\n"), (text) => toBlocks(markdown.lexer(`${head}${text}`)));
        }
    }
    return fit(token.raw, (text) => toBlocks(markdown.lexer(text)));
}

/** Render markdown and pack its blocks into as few rich messages as possible. */
export function toRichMessages(source: string): Array<Array<TextBlock>> {
    const messages: Array<Array<TextBlock>> = [];
    let used = 0;
    for (const blocks of builtIn(markdown.lexer(source.replaceAll("\r\n", "\n"))).flatMap(fitToken)) {
        const size = share(blocks);
        const last = messages.at(-1);
        if (last && used + size <= 1) {
            last.push(...blocks);
            used += size;
        } else {
            messages.push([...blocks]);
            used = size;
        }
    }
    // Markdown that draws nothing, such as a lone link definition, is still an answer.
    const text = source.trim();
    return messages.length === 0 && text ? fit(text, (part) => [{ type: "paragraph", text: part }]) : messages;
}
