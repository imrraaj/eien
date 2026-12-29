import { DeliveryFailed } from "@eien/core";
import type { Address, OutboundMessage, OutputService } from "@eien/core";
import { Result } from "better-result";

/** What a line may start with before its text: quote, list, and indentation. */
const LEAD = String.raw`(?:[ \t]*(?:>|(?:[-*+]|\d+[.)])(?=[ \t])))*[ \t]*`;

/** What must stay as it is. */
const VERBATIM = new RegExp(
    [
        // Fenced blocks, closed or running to the end.
        `^${LEAD}(\`{3,}(?=[^\`\\n]*$)|~{3,})[\\s\\S]*?(?:^${LEAD}\\1[\`~]*[ \\t]*$|(?![\\s\\S]))`,
        // Indented blocks: after an empty line, and not a nested list item.
        String.raw`(?<=^[ \t]*\n)(?:(?: {4}|\t)(?![ \t]*(?:[-*+—–]|\d+[.)])[ \t])[^\n]*(?:\n|(?![\s\S])))+`,
        // Inline code, within one paragraph.
        "(?<!`)(`+)(?!`)(?:(?!\\n[ \\t]*\\n)[\\s\\S])*?[^`]\\2(?!`)",
        String.raw`\bhttps?:\/\/[^\s<>]+`,
    ].join("|"),
    "gm",
);

/** A dash that opens a line (a list item, an attribution) or a table cell is not a pause in a sentence. */
const OPENING_DASH = /^([ \t]*(?:>[ \t]*)*)(?:—[ \t]*|–[ \t]+)(?=\S)/gm;
/** After a list or heading marker it says nothing. */
const MARKED_DASH = /^([ \t>]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]+)(?:—[ \t]*|–[ \t]+)(?=\S)/gm;
const CELL_DASH = /(\|[ \t]*)[—–]/g;
const EMPHASISED_DASH = /([*_]+)[—–](?=\1)/g;
/** Between numbers it is a range or a minus: "9 AM – 5 PM", "3—5". With spaces around it an em dash is still a pause. */
const RANGE_DASH = /(\d(?:[ \t]?[ap]\.?m\b\.?)?)(?:[ \t]*–[ \t]*|—)(?=\p{Sc}?\d)/giu;
const PAUSE_DASH = /(?<![ \t])(?:[ \t]*—[ \t]*|[ \t]+–[ \t]+)/g;

/** House style for everything the bot says: no em dashes, and no spaced en dashes used as one. Code and URLs are left alone. */
export function scrubDashes(text: string): string {
    const scrub = (prose: string, start: number) => {
        /** Prose right after inline code continues its line. */
        const atLineStart = (at: number) => at > 0 || start === 0 || text[start - 1] === "\n";
        return prose
            .replaceAll(MARKED_DASH, (match, lead: string, at: number) => (atLineStart(at) ? lead : match))
            .replaceAll(OPENING_DASH, (match, lead: string, at: number) => (atLineStart(at) ? `${lead}- ` : match))
            .replaceAll(CELL_DASH, "$1-")
            .replaceAll(EMPHASISED_DASH, "$1-")
            .replaceAll(RANGE_DASH, "$1–")
            .replaceAll(PAUSE_DASH, ", ");
    };
    let scrubbed = "";
    let end = 0;
    for (const kept of text.matchAll(VERBATIM)) {
        scrubbed += scrub(text.slice(end, kept.index), end) + kept[0];
        end = kept.index + kept[0].length;
    }
    return scrubbed + scrub(text.slice(end), end);
}

function styled(message: OutboundMessage): OutboundMessage {
    switch (message.kind) {
        case "text":
        case "partial":
        case "choices":
            return { ...message, text: scrubDashes(message.text) };
        case "file":
            return message.caption === undefined ? message : { ...message, caption: scrubDashes(message.caption) };
        case "status":
            return message;
    }
}

/** Sends agent output to the service that owns the address, in house style. */
export function createOutbox(services: ReadonlyArray<OutputService>) {
    const byName = new Map(services.map((service) => [service.name, service]));
    return {
        promptHint: (service: string): string | undefined => byName.get(service)?.promptHint,
        isShared: (to: Address): boolean => byName.get(to.service)?.isShared?.(to.chat) ?? false,

        send(to: Address, message: OutboundMessage): Promise<Result<void, DeliveryFailed>> {
            const service = byName.get(to.service);
            if (service) {
                return service.send(to.chat, styled(message));
            }
            const missing = new DeliveryFailed({
                service: to.service,
                reason: "no_service",
                message: `no output service "${to.service}"`,
            });
            return Promise.resolve(Result.err(missing));
        },
    };
}
