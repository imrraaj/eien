/** A moment on the user's clock, e.g. "Tue 2026-12-22 17:05 Asia/Kolkata". */
export function localTime(at: number, timeZone: string): string {
    const format = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    });
    const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${part.weekday} ${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute} ${timeZone}`;
}

export function isTimeZone(value: string): boolean {
    try {
        new Intl.DateTimeFormat("en-GB", { timeZone: value });
        return true;
    } catch {
        return false;
    }
}
