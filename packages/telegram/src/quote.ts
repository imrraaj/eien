import type { Attachment, Author, InboundEvent } from "@eien/core";

/**
 * A message quoted ahead of the user's instruction: what they replied to, or
 * what a t.me link points at. The agent works on the quote.
 */
export interface QuotedMessage {
    /**
     * "reply" is a Telegram reply; "link" is a t.me message link; "forward" is a message
     * passed on by the user; "own" is a reply to one of the bot's messages.
     */
    kind: "reply" | "link" | "forward" | "own";
    author?: Author;
    /** Chat, channel or group title when the sender has no user profile. */
    source?: string;
    /** The t.me URL for a link quote. */
    link?: string;
    text: string;
    /** Attachments that were copied to the sandbox alongside the text. */
    attachmentCount?: number;
}

/** Long quotes are cut: the instruction matters more than the full source. */
export const QUOTE_LIMIT = 3000;

/** Quotes are context, so they may not crowd out the message itself. */
export const MAX_QUOTE_CONTEXT = 3500;

/** A rendered quote plus the files read alongside it. */
export interface InboundContext {
    readonly text: string;
    readonly attachments: ReadonlyArray<Attachment>;
}

/** Keep user-controlled names on one line and out of the block's brackets. */
function clean(value: string): string {
    return value
        .replaceAll(/[[\]\r\n]+/g, " ")
        .replaceAll(/\s+/g, " ")
        .trim();
}

function who(quote: QuotedMessage): string {
    if (quote.author) {
        const name = clean(quote.author.name);
        const username = quote.author.username ? clean(quote.author.username) : "";
        const handle = username ? ` (@${username})` : "";
        const id = quote.author.id ? `, user id: ${clean(quote.author.id)}` : "";
        return `${name}${handle}${id}`;
    }
    return quote.source ? clean(quote.source) : "an unknown sender";
}

function clipped(text: string): string {
    const trimmed = text.trim();
    if (trimmed.length <= QUOTE_LIMIT) {
        return trimmed;
    }
    return `${trimmed.slice(0, QUOTE_LIMIT).trimEnd()}…`;
}

/** Add quoted context without dropping the message's own text or attachments. */
export function composeInbound(
    event: Extract<InboundEvent, { kind: "message" }>,
    context: InboundContext | undefined,
    replyToBot: boolean,
): Extract<InboundEvent, { kind: "message" }> {
    return {
        ...event,
        ...(context ? { text: context.text } : null),
        attachments: [...event.attachments, ...(context?.attachments ?? [])],
        replyToBot,
    };
}

/** Join quote blocks and the instruction, clipping quotes so the instruction survives. */
export function fitContext(blocks: ReadonlyArray<string>, instruction: string): string {
    const context = blocks.join("\n\n");
    if (context.length > MAX_QUOTE_CONTEXT) {
        return [
            `${context.slice(0, MAX_QUOTE_CONTEXT).trimEnd()}…`,
            "[quoted context truncated]",
            "[end of quoted message]",
            instruction,
        ]
            .filter(Boolean)
            .join("\n\n");
    }
    return [context, instruction].filter(Boolean).join("\n\n");
}

const LABELS = {
    reply: "replying to",
    link: "linked message from",
    forward: "forwarded message from",
    own: "replying to your message",
} as const;

/** Render the context block the agent reads before the instruction. */
export function quoteBlock(quote: QuotedMessage): string {
    const label = LABELS[quote.kind];
    const link = quote.link ? ` (${clean(quote.link)})` : "";
    // A forward is the message itself, not context for one, so it is kept whole.
    const body = quote.kind === "forward" ? quote.text.trim() : clipped(quote.text);
    const quoted = body
        ? body
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n")
        : "> [no text]";
    const files = quote.attachmentCount ? `\n> [${quote.attachmentCount} attachment(s) copied to the sandbox]` : "";
    const from = quote.kind === "own" ? "" : ` ${who(quote)}`;
    return `[${label}${from}${link}]\n${quoted}${files}\n[end of quoted message]`;
}
