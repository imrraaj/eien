import { expect, test } from "bun:test";
import { loadEnv, localTime } from "../../packages/core/src/index.ts";

test("localTime shows the day and hour of the zone, not of the host", () => {
    const at = Date.UTC(2026, 11, 22, 20, 5);
    expect(localTime(at, "Asia/Kolkata")).toBe("Wed 2026-12-23 01:35 Asia/Kolkata");
    expect(localTime(at, "UTC")).toBe("Tue 2026-12-22 20:05 UTC");
    expect(localTime(Date.UTC(2026, 0, 1), "UTC")).toBe("Thu 2026-01-01 00:00 UTC");
});

test("TIMEZONE defaults to the host's zone and rejects unknown ones", () => {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(loadEnv({}).TIMEZONE).toBe(host);
    expect(loadEnv({ TIMEZONE: "" }).TIMEZONE).toBe(host);
    expect(loadEnv({ TIMEZONE: "Europe/Paris" }).TIMEZONE).toBe("Europe/Paris");
    expect(() => loadEnv({ TIMEZONE: "Mars/Base" })).toThrow("TIMEZONE");
});
