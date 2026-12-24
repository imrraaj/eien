/** A "Thinking…" message waiting to be edited into an answer. */
interface Placeholder {
    readonly messageId: number;
    /** Id of the inbound event it was posted for. */
    readonly request: string;
    readonly postedAt: number;
    /** The agent accepted the request, so a run will answer it or end without an answer. */
    admitted: boolean;
}

/** The pending placeholders of each chat. Each belongs to one request, and only that request's answer may claim it. */
export class Placeholders {
    readonly #chats = new Map<string, Array<Placeholder>>();

    add(chat: string, request: string, messageId: number, postedAt = Date.now()): void {
        this.#chats.set(chat, [...(this.#chats.get(chat) ?? []), { messageId, request, postedAt, admitted: false }]);
    }

    /** Mark a request as accepted. Returns its placeholder, if it has one. */
    admit(chat: string, request: string): number | undefined {
        const found = this.#chats.get(chat)?.find((each) => each.request === request);
        if (found) {
            found.admitted = true;
        }
        return found?.messageId;
    }

    /** How long the placeholder of one request has been waiting; 0 when there is none. */
    age(chat: string, request: string, now = Date.now()): number {
        const found = this.#chats.get(chat)?.find((each) => each.request === request);
        return found ? now - found.postedAt : 0;
    }

    /** Claim the placeholder of one request, if it is still pending. */
    take(chat: string, request: string): number | undefined {
        return this.#remove(chat, (each) => each.request === request);
    }

    /** Message ids of accepted requests that have not been answered. */
    admitted(chat: string): Array<number> {
        return (this.#chats.get(chat) ?? []).filter((each) => each.admitted).map((each) => each.messageId);
    }

    /** Forget a message. False when something already claimed it. */
    drop(chat: string, messageId: number): boolean {
        return this.#remove(chat, (each) => each.messageId === messageId) !== undefined;
    }

    #remove(chat: string, matches: (each: Placeholder) => boolean): number | undefined {
        const pending = this.#chats.get(chat) ?? [];
        const found = pending.find(matches);
        if (!found) {
            return undefined;
        }
        const left = pending.filter((each) => each !== found);
        if (left.length > 0) {
            this.#chats.set(chat, left);
        } else {
            this.#chats.delete(chat);
        }
        return found.messageId;
    }
}
