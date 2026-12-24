import { GrammyError } from "grammy";

/** Telegram drops a draft after 30 seconds unless it is sent again. */
const KEEP_ALIVE_MS = 20_000;
/** After a network failure; the answer itself does not depend on drafts. */
const RETRY_MS = 5000;

interface Draft {
    /** Telegram animates changes to a draft with the same id. */
    readonly id: number;
    /** Id of the inbound event the text will answer. */
    readonly request: string | undefined;
    text: string;
    sentText: string;
    /** Not to be sent again before this. */
    nextAt: number;
    timer?: ReturnType<typeof setTimeout>;
    sending?: Promise<void>;
    /** The answer is out, or Telegram refuses drafts here. */
    over: boolean;
}

export interface DraftOptions {
    /** Show a draft in the chat; throws whatever grammY throws. */
    send: (chat: string, draftId: number, text: string, request: string | undefined) => Promise<void>;
    /** Shortest time between two updates of one draft. */
    intervalMs: number;
    /** Telegram refused a draft, so this answer will only be shown when finished. */
    onRefused: (chat: string, error: unknown) => void;
}

/**
 * Answers shown while they are being written, at most one per chat. Updates are sent one at a
 * time, always with the newest text, and never hold up the agent.
 */
export class Drafts {
    readonly #options: DraftOptions;
    readonly #chats = new Map<string, Draft>();
    #lastId = 0;

    constructor(options: DraftOptions) {
        this.#options = options;
    }

    /** Show `text`, all that is written so far of the answer to `request`. */
    show(chat: string, text: string, request: string | undefined): void {
        let draft = this.#chats.get(chat);
        if (!draft || draft.request !== request) {
            if (draft) {
                this.#stop(draft);
            }
            this.#lastId += 1;
            draft = { id: this.#lastId, request, text, sentText: "", nextAt: 0, over: false };
            this.#chats.set(chat, draft);
        }
        draft.text = text;
        this.#plan(chat, draft);
    }

    /** Whether the draft in the chat is of the answer to `request`. */
    isFor(chat: string, request: string | undefined): boolean {
        const draft = this.#chats.get(chat);
        return draft !== undefined && draft.request === request;
    }

    /** Stop the draft. Once this resolves no update is on its way, so none can appear below the answer. */
    async end(chat: string): Promise<void> {
        const draft = this.#chats.get(chat);
        if (!draft) {
            return;
        }
        this.#chats.delete(chat);
        this.#stop(draft);
        await draft.sending;
    }

    async endAll(): Promise<void> {
        await Promise.all([...this.#chats.keys()].map((chat) => this.end(chat)));
    }

    #stop(draft: Draft): void {
        draft.over = true;
        clearTimeout(draft.timer);
    }

    /** Set the timer for the next update, unless one is being sent: that one plans the next itself. */
    #plan(chat: string, draft: Draft): void {
        if (draft.over || draft.sending) {
            return;
        }
        clearTimeout(draft.timer);
        const wait = draft.nextAt - Date.now() + (draft.text === draft.sentText ? KEEP_ALIVE_MS : 0);
        draft.timer = setTimeout(
            () => {
                draft.sending = this.#send(chat, draft).finally(() => {
                    draft.sending = undefined;
                    this.#plan(chat, draft);
                });
            },
            Math.max(0, wait),
        );
    }

    async #send(chat: string, draft: Draft): Promise<void> {
        const { text } = draft;
        try {
            await this.#options.send(chat, draft.id, text, draft.request);
            draft.sentText = text;
            draft.nextAt = Date.now() + this.#options.intervalMs;
        } catch (error) {
            const flood = error instanceof GrammyError ? error.parameters.retry_after : undefined;
            if (error instanceof GrammyError && flood === undefined && error.error_code < 500) {
                draft.over = true;
                this.#options.onRefused(chat, error);
                return;
            }
            draft.nextAt = Date.now() + (flood === undefined ? RETRY_MS : flood * 1000);
        }
    }
}
