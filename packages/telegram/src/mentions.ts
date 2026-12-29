/** Telegram group mention/reply routing. */

export interface GroupGateInput {
    isGroup: boolean;
    text: string;
    botUsername: string;
    botId: number;
    entities?: ReadonlyArray<{ type: string; user?: { id: number } }>;
    replyToBot: boolean;
}

export interface GroupGateResult {
    respond: boolean;
    text: string;
}

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** Free-text names that address the bot, next to its username. */
const BOT_NAMES = ["eienbot", "eien"] as const;

function escapeRegExp(value: string): string {
    return value.replaceAll(ESCAPE, String.raw`\$&`);
}

/** Whole-word, case-insensitive matcher for the given bot names. A name inside a path, URL, or address is not one. */
function namePattern(names: ReadonlyArray<string>): RegExp {
    const word = String.raw`\p{L}\p{N}`;
    const before = `(?<![${word}_/@=]|[${word}][.-])`;
    const after = `(?![${word}_/@]|[.-][${word}])`;
    return new RegExp(`${before}(?:${names.map(escapeRegExp).join("|")})${after}`, "iu");
}

/** `@username` with anything but Latin letters after it: other scripts are written without a space. */
const mentionPattern = (botUsername: string) => new RegExp(`(?<!\\w)@${escapeRegExp(botUsername)}\\b`, "iu");

/** Remove one occurrence of `phrase` with the spaces around it, leaving line breaks and indentation alone. */
export function withoutPhrase(text: string, phrase: string | RegExp, flags = ""): string {
    const source = typeof phrase === "string" ? escapeRegExp(phrase) : phrase.source;
    return text.replace(new RegExp(`[ \\t]*(?:${source})[ \\t]*`, `${flags}u`), (match, offset: number) => {
        const before = text[offset - 1];
        const after = text[offset + match.length];
        // A space is only needed between two words, not at the edge of a line.
        return before === undefined || before === "\n" || after === undefined || after === "\n" ? "" : " ";
    });
}

/**
 * Remove the first name used to address the bot, keeping later occurrences of the word. With
 * `leadingOnly`, a name in the middle of a sentence is part of it and stays.
 */
function stripBotName(text: string, name: RegExp, leadingOnly: boolean): string {
    const found = name.exec(text);
    if (!found || (leadingOnly && text.slice(0, found.index).trim() !== "")) {
        return text;
    }
    return withoutPhrase(text, name, "i").trim();
}

/** Remove every `@botusername` occurrence from the message. */
export function stripMention(text: string, botUsername: string): string {
    const mention = mentionPattern(botUsername);
    let stripped = text;
    for (
        let next = withoutPhrase(stripped, mention, "i");
        next !== stripped;
        next = withoutPhrase(stripped, mention, "i")
    ) {
        stripped = next;
    }
    return stripped.trim();
}

/**
 * In private chats always respond. In groups, respond only when the bot is
 * named, mentioned, replied to, or sent a command that is not for another bot.
 */
export function groupGate(input: GroupGateInput): GroupGateResult {
    const { botUsername, text } = input;
    // The live username counts too, so a bot named e.g. "eienrobot" answers to it.
    const name = namePattern([botUsername, ...BOT_NAMES]);

    if (!input.isGroup) {
        return { respond: true, text: text.startsWith("/") ? text : stripBotName(text, name, true) };
    }

    // "/stop" or "/stop@somebot"; "/home/x" is not a command.
    const command = /^(\/\w+)(?:@(\w+)|(?=\s|$))/.exec(text);
    if (command) {
        const [addressed, bare = "", target = botUsername] = command;
        return target.toLowerCase() === botUsername.toLowerCase()
            ? // Its arguments may contain the name, as in `/setmodel eien/some-model`.
              { respond: true, text: stripMention(bare + text.slice(addressed.length), botUsername) }
            : { respond: false, text };
    }

    const pointedAt =
        input.replyToBot ||
        mentionPattern(botUsername).test(text) ||
        // How Telegram marks a mention of a user by name.
        input.entities?.some((entity) => entity.type === "text_mention" && entity.user?.id === input.botId) === true;
    if (!pointedAt && !name.test(text)) {
        return { respond: false, text };
    }
    return { respond: true, text: stripBotName(stripMention(text, botUsername), name, pointedAt) };
}
