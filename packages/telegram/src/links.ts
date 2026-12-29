import { errorText } from "@eien/core";
import type { Attachment, Author } from "@eien/core";
import { Result, TaggedError } from "better-result";
import { GrammyError } from "grammy";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import { downloadAttachment, messageText, timeoutSignal } from "./attachments.ts";
import { authorFrom, authorFromChat } from "./author.ts";

/** A t.me message link could not be read. */
export class LinkReadFailed extends TaggedError("LinkReadFailed")<{ message: string; cause?: unknown }> {}

/** One parsed link: where the message lives and its id inside that chat. */
export interface MessageLink {
    /** The URL exactly as it appeared, so it can be removed from the instruction. */
    raw: string;
    /** A chat id, or an `@username` for public chats. */
    chat: string;
    messageId: number;
}

/** What a linked message contributes to the prompt. */
export interface LinkedMessage {
    author?: Author;
    text: string;
    attachments: Array<Attachment>;
}

/** Telegram answers a forward quickly, or not at all. */
const FORWARD_TIMEOUT_MS = 30_000;

// t.me/<username>/<id>, t.me/<username>/<topic>/<id>, and t.me/c/<id>/<id> (private chats).
const LINK =
    /https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:c\/(\d+)|([a-z]\w{3,}))((?:\/\d+)+)(?!\w|\/\w)(?:\?[\w=&%-]+)?/gi;

/** Every t.me message link in the text, in order. Chat links without a message id are skipped. */
export function messageLinks(text: string): Array<MessageLink> {
    const links: Array<MessageLink> = [];
    for (const match of text.matchAll(LINK)) {
        const [raw, internal, username, tail] = match;
        const ids = tail?.split("/").filter(Boolean) ?? [];
        const messageId = Number(ids.at(-1));
        if (!raw || !Number.isSafeInteger(messageId)) {
            continue;
        }
        // Forum links add a topic id before the message id; the last segment is always the message.
        links.push({
            raw,
            chat: internal ? `-100${internal}` : `@${username}`,
            messageId,
        });
    }
    return links;
}

function describe(error: unknown): string {
    return error instanceof GrammyError ? error.description : errorText(error);
}

/** Sender metadata of the original post, from the forward Telegram stamps on the copy. */
export function forwardedBy(message: Message): { author?: Author } {
    const origin = message.forward_origin;
    switch (origin?.type) {
        case "user":
            return { author: authorFrom(origin.sender_user) };
        case "hidden_user":
            return { author: { id: "", name: origin.sender_user_name } };
        case "chat":
            return { author: authorFromChat(origin.sender_chat) };
        case "channel":
            return { author: authorFromChat(origin.chat) };
        default:
            return {};
    }
}

/**
 * Read a linked message by forwarding it into the current chat, then deleting
 * the copy. Bot API has no get-message call, and a forward is the one way to
 * receive a message the bot did not just get in an update.
 */
export async function readLinkedMessage(
    api: Api,
    link: MessageLink,
    into: string,
    fileRoot: string,
    threadId: number | undefined,
): Promise<Result<LinkedMessage, LinkReadFailed>> {
    if (/[?&]comment=/.test(link.raw)) {
        // The rest of the link names the post, not the comment.
        return Result.err(new LinkReadFailed({ message: "it points at a comment, and only posts can be read" }));
    }
    const forwarded = await Result.tryPromise({
        try: () =>
            api.forwardMessage(
                into,
                link.chat,
                link.messageId,
                {
                    disable_notification: true,
                    ...(threadId === undefined ? null : { message_thread_id: threadId }),
                },
                timeoutSignal(FORWARD_TIMEOUT_MS),
            ),
        catch: (error) =>
            new LinkReadFailed({
                message: `could not forward it here: ${describe(error)}`,
                cause: error,
            }),
    });
    if (forwarded.isErr()) {
        return forwarded;
    }

    const message = forwarded.value;
    // The copy is only a delivery vehicle; the text goes into the prompt instead.
    void api.deleteMessage(into, message.message_id).catch(() => undefined);

    const downloaded = await downloadAttachment(api, message, fileRoot);
    const attachments = downloaded.isOk() && downloaded.value ? [downloaded.value] : [];
    const note = downloaded.isErr() ? `\n[attachment could not be read: ${downloaded.error.message}]` : "";

    return Result.ok({
        ...forwardedBy(message),
        text: `${messageText(message)}${note}`,
        attachments,
    });
}
