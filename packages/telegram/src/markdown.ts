/**
 * Convert model markdown into Telegram-safe HTML and split it into messages.
 *
 * `marked` parses; the renderer below emits only Telegram's HTML subset (<b>, <i>,
 * <s>, <code>, <pre>, <a>, <blockquote>). Each top-level block renders on its own,
 * so a chunk never cuts through an open tag.
 */

import { Marked, type RendererObject, type Tokens } from "marked";

export const TELEGRAM_CHUNK_LIMIT = 3_900;

const SAFE_URL = /^(https?:\/\/|tg:\/\/|mailto:)/i;

function escapeHtml(value: string): string {
    return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function link(href: string, label: string): string {
    return SAFE_URL.test(href) ? `<a href="${escapeHtml(href).replaceAll('"', "&quot;")}">${label}</a>` : label;
}

function pre(text: string, lang = ""): string {
    const language = lang.replace(/[^\w+-]/g, "").slice(0, 32);
    const open = language ? `<pre><code class="language-${language}">` : "<pre><code>";
    return `${open}${escapeHtml(text.replace(/\s+$/, ""))}</code></pre>`;
}

/** Block renderers end with a newline; `render` trims the last one. */
const renderer: RendererObject = {
    space: () => "",
    hr: () => "──────────\n",
    heading({ tokens }) {
        return `<b>${this.parser.parseInline(tokens)}</b>\n`;
    },
    paragraph({ tokens }) {
        return `${this.parser.parseInline(tokens)}\n`;
    },
    blockquote({ tokens }) {
        return `<blockquote>${this.parser.parse(tokens).trim()}</blockquote>\n`;
    },
    code: ({ text, lang }) => `${pre(text, lang)}\n`,
    table: ({ raw }) => `<pre>${escapeHtml(raw.trim())}</pre>\n`,
    html: ({ text }) => escapeHtml(text),
    list({ items, ordered, start }) {
        const first = typeof start === "number" ? start : 1;
        const lines = items.map((item, index) => {
            const marker = item.task ? (item.checked ? "☑" : "☐") : ordered ? `${first + index}.` : "•";
            const body = item.tokens.map((token) => this.parser.parse([token]).trim()).filter(Boolean);
            return `${marker} ${body.join("\n").replaceAll("\n", "\n  ")}`;
        });
        return `${lines.join("\n")}\n`;
    },
    checkbox: () => "",
    strong({ tokens }) {
        return `<b>${this.parser.parseInline(tokens)}</b>`;
    },
    em({ tokens }) {
        return `<i>${this.parser.parseInline(tokens)}</i>`;
    },
    del({ tokens }) {
        return `<s>${this.parser.parseInline(tokens)}</s>`;
    },
    codespan: ({ text }) => `<code>${escapeHtml(text)}</code>`,
    br: () => "\n",
    link({ href, tokens }) {
        return link(href, this.parser.parseInline(tokens));
    },
    image: ({ href, text }) => link(href, escapeHtml(text || href)),
    text(token) {
        return "tokens" in token && token.tokens ? this.parser.parseInline(token.tokens) : escapeHtml(token.text);
    },
};

const markdown = new Marked({ gfm: true, renderer });

function render(source: string): string {
    return markdown.parse(source, { async: false }).trim();
}

/** Split text into pieces of at most `max`, preferring line and then word boundaries. */
function pieces(text: string, max: number): string[] {
    const out: string[] = [];
    let rest = text.replace(/\s+$/, "");
    while (rest.length > max) {
        const at = [rest.lastIndexOf("\n", max), rest.lastIndexOf(" ", max)].find((index) => index > 0);
        out.push(rest.slice(0, at ?? max));
        rest = rest.slice(at === undefined ? max : at + 1);
    }
    if (rest) out.push(rest);
    return out;
}

/** Draw `text`, splitting it on line or word boundaries until each piece's HTML fits. */
function fit(text: string, limit: number, draw: (text: string) => string): string[] {
    const html = draw(text);
    if (html.length <= limit || text.length < 2) return html ? [html] : [];
    // Scale by how much markup grew the text; always strictly shorter, so this ends.
    const max = Math.max(1, Math.min(text.length - 1, Math.floor((text.length * limit) / html.length)));
    return pieces(text, max).flatMap((piece) => fit(piece, limit, draw));
}

/** Rendered top-level blocks, each short enough for one message. */
function blocks(source: string, limit: number): string[] {
    return markdown.lexer(source.replaceAll("\r\n", "\n")).flatMap((token) => {
        if (token.type !== "code") return fit(token.raw, limit, render);
        const code = token as Tokens.Code;
        return fit(code.text, limit, (text) => pre(text, code.lang));
    });
}

/** Render markdown and pack blocks into Telegram-sized HTML messages. */
export function toTelegramChunks(source: string, limit = TELEGRAM_CHUNK_LIMIT): string[] {
    const chunks: string[] = [];
    for (const block of blocks(source, limit)) {
        const last = chunks.at(-1);
        if (last !== undefined && last.length + block.length + 1 <= limit)
            chunks[chunks.length - 1] = `${last}\n${block}`;
        else chunks.push(block);
    }
    return chunks.length > 0 ? chunks : [""];
}

/** Strip tags for a plain-text fallback when Telegram rejects the markup. */
export function htmlToPlainText(html: string): string {
    return html
        .replace(/<a href="([^"]+)">([\s\S]*?)<\/a>/g, (_match, url: string, label: string) =>
            label === url ? label : `${label} (${url})`,
        )
        .replace(/<\/(pre|blockquote)>/g, "\n")
        .replace(/<[^>]+>/g, "")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&");
}
