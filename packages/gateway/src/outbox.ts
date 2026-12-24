import { DeliveryFailed } from "@eien/core";
import type { Address, OutboundMessage, OutputService } from "@eien/core";
import { Result } from "better-result";

/** Fenced blocks (closed or running to the end) and inline code. */
const CODE = /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(`+)(?!`)[^\n]*?[^`\n]\2(?!`)/gm;

/** A dash that opens a line (a list item, an attribution) or fills a table cell is not a pause in a sentence. */
const OPENING_DASH = /^([ \t]*(?:>[ \t]*)*)(?:—[ \t]*|–[ \t]+)(?=\S)/gm;
const CELL_DASH = /(\|[ \t]*)[—–](?=[ \t]*\|)/g;

/** House style for everything the bot says: no em dashes, and no spaced en dashes used as one. Code is left alone. */
export function scrubDashes(text: string): string {
    const scrub = (prose: string, start: number) =>
        prose
            // Prose right after inline code continues its line.
            .replaceAll(OPENING_DASH, (match, lead: string, at: number) =>
                at > 0 || start === 0 || text[start - 1] === "\n" ? `${lead}- ` : match,
            )
            .replaceAll(CELL_DASH, "$1-")
            .replaceAll(/[ \t]*—[ \t]*|[ \t]+–[ \t]+/g, ", ");
    let scrubbed = "";
    let end = 0;
    for (const code of text.matchAll(CODE)) {
        scrubbed += scrub(text.slice(end, code.index), end) + code[0];
        end = code.index + code[0].length;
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
