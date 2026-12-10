import { DeliveryFailed, type Address, type OutboundMessage, type OutputService } from "@eien/core";
import { Result } from "better-result";

/** House style for everything the bot says: no em dashes, and no spaced en dashes used as one. */
export function scrubDashes(text: string): string {
    return text.replace(/[ \t]*—[ \t]*|[ \t]+–[ \t]+/g, ", ");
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
