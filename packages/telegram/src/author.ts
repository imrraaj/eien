import type { Author } from "@eien/core";

/** The Telegram fields we need to identify a sender. */
export interface TelegramUser {
    id: number;
    first_name: string;
    last_name?: string;
    username?: string;
}

/** The fields of a chat that sends messages on its own behalf (channels, anonymous admins). */
export interface TelegramChat {
    id: number;
    title?: string;
    username?: string;
}

/** Stable author metadata for a group message; names are display-only, the id is identity. */
export function authorFrom(user: TelegramUser): Author {
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || String(user.id);
    return {
        id: String(user.id),
        name,
        ...(user.username ? { username: user.username } : null),
    };
}

/** Author metadata for a message sent on behalf of a chat. */
export function authorFromChat(chat: TelegramChat): Author {
    const name = chat.title ?? chat.username ?? String(chat.id);
    return { id: String(chat.id), name, ...(chat.username ? { username: chat.username } : null) };
}

/** The sender of a message: a user, or the chat when it was sent on the chat's behalf. */
export function senderOf(message: { from?: TelegramUser; sender_chat?: TelegramChat }): Author | undefined {
    // Telegram fills in a stand-in user next to a chat, so the chat comes first.
    if (message.sender_chat) {
        return authorFromChat(message.sender_chat);
    }
    return message.from && authorFrom(message.from);
}
