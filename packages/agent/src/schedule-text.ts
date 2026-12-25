import { localTime } from "@eien/core";

/** Delays, durations, and schedule listing shared by the tool and the bot commands. */

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const PART = String.raw`(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hours?|d|days?)`;

/** Parse a delay like "30s", "2m", "1h 30m", "2d"; a bare number is minutes. */
export function parseDelay(input: string): number | undefined {
    const text = input.trim().toLowerCase();
    const bare = /^\d+(?:\.\d+)?$/.test(text) ? `${text}m` : text;
    if (!new RegExp(`^${PART}(?:\\s*${PART})*$`).test(bare)) {
        return undefined;
    }

    let total = 0;
    for (const [, value, unit] of bare.matchAll(new RegExp(PART, "g"))) {
        total += Number(value) * (UNIT_MS[unit?.[0] ?? ""] ?? Number.NaN);
    }
    const rounded = Math.round(total);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : undefined;
}

function pair(total: number, size: number, big: string, small: string): string {
    const rest = total % size;
    return `${Math.floor(total / size)}${big}${rest === 0 ? "" : ` ${rest}${small}`}`;
}

/** Compact human duration in at most two units: 45s, 15m, 1h 30m, 1d 12h. */
export function formatDuration(ms: number): string {
    const seconds = Math.max(1, Math.round(ms / 1000));
    if (seconds < 60) {
        return `${seconds}s`;
    }
    if (seconds < 3600) {
        return pair(seconds, 60, "m", "s");
    }
    const minutes = Math.round(seconds / 60);
    if (minutes < 1440) {
        return pair(minutes, 60, "h", "m");
    }
    return pair(Math.round(minutes / 60), 24, "d", "h");
}

export interface ScheduleInfo {
    name: string;
    prompt: string;
    everyMs?: number;
    /** Repeats at these times of day instead of at an interval. */
    cron?: string;
    nextAt: number;
}

const PREVIEW = 80;

function preview(prompt: string): string {
    const line = prompt.split("\n")[0]?.trim() ?? "";
    return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1).trimEnd()}…` : line;
}

function repeats({ everyMs, cron }: ScheduleInfo): string {
    if (cron !== undefined) {
        return `, repeats at "${cron}"`;
    }
    return everyMs === undefined ? "" : `, every ${formatDuration(everyMs)}`;
}

/** One line per schedule: `name: in 12m (Fri 2026-12-25 09:00 Asia/Kolkata), every 15m. prompt preview`. */
export function formatSchedules(items: ReadonlyArray<ScheduleInfo>, now: number, timeZone?: string): string {
    if (items.length === 0) {
        return "No schedules.";
    }

    return [...items]
        .sort((a, b) => a.nextAt - b.nextAt)
        .map((item) => {
            const when = item.nextAt <= now ? "due now" : `in ${formatDuration(item.nextAt - now)}`;
            const clock = timeZone === undefined ? "" : ` (${localTime(item.nextAt, timeZone)})`;
            return `${item.name}: ${when}${clock}${repeats(item)}. ${preview(item.prompt)}`;
        })
        .join("\n");
}
