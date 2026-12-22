import { DeliveryFailed, type Address, type OutboundMessage, type OutputService } from "@eien/core";
import { Result } from "better-result";

/** Fenced blocks (closed or running to the end) and inline code. */
const CODE = /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|(`+)(?!`)[^\n]*?[^`\n]\2(?!`)/gm;

/** House style for everything the bot says: no em dashes, and no spaced en dashes used as one. Code is left alone. */
export function scrubDashes(text: string): string {
    const scrub = (prose: string) => prose.replace(/[ \t]*—[ \t]*|[ \t]+–[ \t]+/g, ", ");
    let scrubbed = "";
    let end = 0;
    for (const code of text.matchAll(CODE)) {
        scrubbed += scrub(text.slice(end, code.index)) + code[0];
        end = code.index + code[0].length;
    }
    return scrubbed + scrub(text.slice(end));
}

function styled(message: OutboundMessage): OutboundMessage {
    switch (message.kind) {
        case "text":
        case "choices":
            return { ...message, text: scrubDashes(message.text) };
        case "file":
            return message.caption === undefined ? message : { ...message, caption: scrubDashes(message.caption) };
        case "status":
            return message;
    }
}

/** Sends agent output to the service that owns the address, in house style. */
export function createOutbox(services: readonly OutputService[]) {
    const byName = new Map(services.map((service) => [service.name, service]));
    return {
        promptHint: (service: string): string | undefined => byName.get(service)?.promptHint,

        send(to: Address, message: OutboundMessage): Promise<Result<void, DeliveryFailed>> {
            const service = byName.get(to.service);
            if (service) return service.send(to.chat, styled(message));
            const missing = new DeliveryFailed({
                service: to.service,
                reason: "no_service",
                message: `no output service "${to.service}"`,
            });
            return Promise.resolve(Result.err(missing));
        },
    };
}
