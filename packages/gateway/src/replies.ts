import { formatDuration } from "@eien/agent";
import type { ScheduleInfo } from "@eien/agent";
import cronstrue from "cronstrue";
import { scrubDashes } from "./outbox.ts";

/** What commands answer, as Markdown; each service renders it its own way. */

const DAY_MS = 86_400_000;

/** Text that must show as it is, such as a name the user or the model chose. */
export function literal(text: string): string {
    return text.replaceAll(/\s+/g, " ").replaceAll(/[!-/:-@[-`{-~]/g, String.raw`\$&`);
}

function table(header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string {
    return [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}

/** A moment on the user's clock, short enough for a phone: "Fri 1 Jan, 10:01". */
function clock(at: number, now: number, timeZone: string): string {
    return new Intl.DateTimeFormat("en-GB", {
        timeZone,
        weekday: "short",
        day: "numeric",
        month: "short",
        // Without a year, a date means the next one by that name.
        ...(at - now > 300 * DAY_MS ? { year: "numeric" } : null),
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).format(at);
}

function repeats({ cron, everyMs }: ScheduleInfo): string {
    if (cron !== undefined) {
        const words = cronstrue.toString(cron, { use24HourTimeFormat: true, throwExceptionOnParseError: false });
        return literal(words.startsWith("An error") ? cron : words);
    }
    return everyMs === undefined ? "once" : `every ${formatDuration(everyMs)}`;
}

/** How a name looks in a reply. */
const shown = (name: string): string => scrubDashes(name).replaceAll(/\s+/g, " ").trim();

/** The schedule the user means by `typed`: its name, or its name as the bot shows it. */
export function scheduleNamed(items: ReadonlyArray<ScheduleInfo>, typed: string): string | undefined {
    const names = items.map(({ name }) => name);
    return names.find((name) => name === typed) ?? names.find((name) => shown(name) === shown(typed));
}

export function schedulesReply(items: ReadonlyArray<ScheduleInfo>, now: number, timeZone: string): string {
    if (items.length === 0) {
        return "No schedules.";
    }
    const sorted = [...items].sort((a, b) => a.nextAt - b.nextAt);
    // On a phone a column that says "once" everywhere only takes room.
    const repeating = items.some((item) => item.cron !== undefined || item.everyMs !== undefined);
    const rows = sorted.map((item) => {
        const left = item.nextAt <= now ? "due now" : `in ${formatDuration(item.nextAt - now)}`;
        const next = `${clock(item.nextAt, now, timeZone)}<br>${left}`;
        return [literal(item.name), next, ...(repeating ? [repeats(item)] : [])];
    });
    return [
        table(["Name", "Next", ...(repeating ? ["Repeats"] : [])], rows),
        `Times are in ${literal(timeZone)}. Cancel one with /unschedule and its name.`,
    ].join("\n\n");
}

interface Command {
    name: string;
    usage?: string;
    description: string;
}

export function helpReply(commands: ReadonlyArray<Command>): string {
    const rows = commands.map(({ name, usage, description }) => [
        `/${name}${usage ? ` ${literal(usage)}` : ""}`,
        literal(description),
    ]);
    return [
        "Send me a task; I work in the sandbox with bash, read, write, and edit.",
        table(["Command", "What it does"], rows),
    ].join("\n\n");
}

/** Facts by name, such as the bot's status. */
export function factsReply(facts: Readonly<Record<string, string | number>>): string {
    return table(
        ["Setting", "Value"],
        Object.entries(facts).map(([name, value]) => [name, literal(String(value))]),
    );
}
