/** Telegram group mention/reply routing. */

export interface MentionEntity {
    type: string;
    offset: number;
    length: number;
    user?: { id: number; username?: string };
}

export interface GroupGateInput {
    isGroup: boolean;
    text: string;
    botUsername: string;
    botId: number;
    entities?: ReadonlyArray<MentionEntity>;
    replyToBot: boolean;
    /** Names that address the bot in free text, case-insensitive. Defaults to {@link DEFAULT_BOT_NAMES}. */
    botNames?: ReadonlyArray<string>;
}

export interface GroupGateResult {
    respond: boolean;
    text: string;
}

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** Free-text names that address the bot, e.g. "eien" or "eienbot". */
const DEFAULT_BOT_NAMES = ["eienbot", "eien"] as const;

function escapeRegExp(value: string): string {
    return value.replaceAll(ESCAPE, String.raw`\$&`);
}

/** Whole-word, case-insensitive matcher for the given bot names, longest first so "eienbot" wins over "eien". */
function namePattern(names: ReadonlyArray<string>, flags: string): RegExp {
    const alternatives = [...names]
        .filter((name) => name.length > 0)
        .sort((left, right) => right.length - left.length)
        .map(escapeRegExp);
    if (alternatives.length === 0) {
        return /(?!)/u;
    }
    // Underscore is a word character in Telegram usernames, so reject it explicitly on both sides.
    return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}_])`, `${flags}u`);
}

/** True when the text contains one of the bot's names as a standalone word. */
function messageNamesBot(text: string, names: ReadonlyArray<string> = DEFAULT_BOT_NAMES): boolean {
    return namePattern(names, "i").test(text);
}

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
 * Remove the first `eien`/`eienbot` used to address the bot, keeping later occurrences of the
 * word. With `leadingOnly`, a name in the middle of a sentence is part of it and stays.
 */
function stripBotName(text: string, names: ReadonlyArray<string>, leadingOnly: boolean): string {
    const name = namePattern(names, "i");
    const found = name.exec(text);
    if (!found || (leadingOnly && text.slice(0, found.index).trim() !== "")) {
        return text;
    }
    return withoutPhrase(text, name, "i").trim();
}

/** Remove every `@botusername` occurrence from the message. */
export function stripMention(text: string, botUsername: string): string {
    const mention = new RegExp(`@${escapeRegExp(botUsername)}\\b`, "u");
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
 * Entity-based mention detection (what Telegram itself considers a mention),
 * with a text fallback for clients/tests that omit entities.
 */
export function messageMentionsBot(input: {
    text: string;
    botUsername: string;
    botId: number;
    entities?: ReadonlyArray<MentionEntity>;
}): boolean {
    const username = input.botUsername.toLowerCase();

    for (const entity of input.entities ?? []) {
        if (entity.type === "mention") {
            const value = input.text.slice(entity.offset, entity.offset + entity.length);
            if (value.toLowerCase() === `@${username}`) {
                return true;
            }
        }
        if (entity.type === "text_mention" && entity.user?.id === input.botId) {
            return true;
        }
    }

    return new RegExp(`@${escapeRegExp(input.botUsername)}\\b`, "i").test(input.text);
}

function commandTargetsBot(text: string, botUsername: string): boolean {
    const target = text.match(/^\/\w+@([A-Za-z0-9_]+)/)?.[1];
    return target?.toLowerCase() === botUsername.toLowerCase();
}

/** Telegram only delivers group commands addressed to a bot; treat them as ours. */
function bareCommand(text: string): boolean {
    return /^\/\w+(?:\s|$)/.test(text);
}

/**
 * In private chats always respond. In groups, respond only when the bot is
 * named, mentioned, replied to, or sent /cmd@botusername.
 */
export function groupGate(input: GroupGateInput): GroupGateResult {
    // The live username counts too, so a bot named e.g. "eienrobot" answers to it.
    const names = [input.botUsername, ...(input.botNames ?? DEFAULT_BOT_NAMES)];

    if (!input.isGroup) {
        const isCommand = input.text.startsWith("/");
        return { respond: true, text: isCommand ? input.text : stripBotName(input.text, names, true) };
    }

    const addressed =
        messageMentionsBot(input) ||
        messageNamesBot(input.text, names) ||
        input.replyToBot ||
        commandTargetsBot(input.text, input.botUsername) ||
        bareCommand(input.text);

    if (!addressed) {
        return { respond: false, text: input.text };
    }
    const text = stripMention(input.text, input.botUsername);
    // A command's arguments may contain the name, as in `/setmodel eien/some-model`.
    return { respond: true, text: text.startsWith("/") ? text : stripBotName(text, names, false) };
}
