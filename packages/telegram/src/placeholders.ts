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

    add(chat: string, request: string, messageId: number): void {
        this.#chats.set(chat, [
            ...(this.#chats.get(chat) ?? []),
            { messageId, request, postedAt: Date.now(), admitted: false },
        ]);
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
    age(chat: string, request: string): number {
        const found = this.#chats.get(chat)?.find((each) => each.request === request);
        return found ? Date.now() - found.postedAt : 0;
    }

    /** Claim the placeholder of one request, if it is still pending. */
    take(chat: string, request: string): number | undefined {
        return this.#takeWhere(chat, (each) => each.request === request)[0];
    }

    /** Claim those of accepted requests that were not answered. */
    takeAdmitted(chat: string): Array<number> {
        return this.#takeWhere(chat, (each) => each.admitted);
    }

    /** Claim every placeholder, by chat. */
    takeAll(): Array<[chat: string, messageId: number]> {
        const all = [...this.#chats].flatMap(([chat, pending]) =>
            pending.map((each): [string, number] => [chat, each.messageId]),
        );
        this.#chats.clear();
        return all;
    }

    #takeWhere(chat: string, matches: (each: Placeholder) => boolean): Array<number> {
        const pending = this.#chats.get(chat) ?? [];
        const left = pending.filter((each) => !matches(each));
        if (left.length > 0) {
            this.#chats.set(chat, left);
        } else {
            this.#chats.delete(chat);
        }
        return pending.filter(matches).map((each) => each.messageId);
    }
}
