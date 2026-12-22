/** A "Thinking…" message waiting to be edited into an answer. */
interface Placeholder {
    readonly messageId: number;
    /** Id of the inbound event it was posted for. */
    readonly request: string;
    /** The agent accepted the request, so a run's answer may claim it. */
    admitted: boolean;
}

/**
 * The pending placeholders of each chat, oldest first. Direct replies claim the one of
 * their own request; answers, which arrive in the order requests were admitted, claim the
 * oldest admitted one. A placeholder still being prepared is therefore never taken early.
 */
export class Placeholders {
    readonly #chats = new Map<string, Placeholder[]>();

    add(chat: string, request: string, messageId: number): void {
        this.#chats.set(chat, [...(this.#chats.get(chat) ?? []), { messageId, request, admitted: false }]);
    }

    /** Mark a request as accepted. False when it has no placeholder. */
    admit(chat: string, request: string): boolean {
        const found = this.#chats.get(chat)?.find((each) => each.request === request);
        if (found) found.admitted = true;
        return found !== undefined;
    }

    /** Claim the placeholder of one request, if it is still pending. */
    take(chat: string, request: string): number | undefined {
        return this.#remove(chat, (each) => each.request === request);
    }

    /** Claim the oldest placeholder whose request was accepted. */
    takeAnswered(chat: string): number | undefined {
        return this.#remove(chat, (each) => each.admitted);
    }

    /** Message ids of accepted requests that have not been answered. */
    admitted(chat: string): number[] {
        return (this.#chats.get(chat) ?? []).filter((each) => each.admitted).map((each) => each.messageId);
    }

    /** Forget a message. False when something already claimed it. */
    drop(chat: string, messageId: number): boolean {
        return this.#remove(chat, (each) => each.messageId === messageId) !== undefined;
    }

    #remove(chat: string, matches: (each: Placeholder) => boolean): number | undefined {
        const pending = this.#chats.get(chat) ?? [];
        const found = pending.find(matches);
        if (!found) return undefined;
        const left = pending.filter((each) => each !== found);
        if (left.length > 0) this.#chats.set(chat, left);
        else this.#chats.delete(chat);
        return found.messageId;
    }
}
