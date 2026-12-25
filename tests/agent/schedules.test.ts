import { describe, expect, test } from "bun:test";
import { nextCron, nextOccurrence, planSchedule } from "../../packages/agent/src/schedules.ts";

/** Thu 2026-12-24 15:30 in Kolkata. */
const now = Date.parse("2026-12-24T10:00:00Z");
const clock = { now, timeZone: "Asia/Kolkata" };

const rejection = (request: Parameters<typeof planSchedule>[0], taken = new Set<string>()) => {
    const planned = planSchedule(request, taken, clock);
    if (planned.isOk()) {
        throw new Error("expected a rejection");
    }
    expect(planned.error._tag).toBe("ScheduleRejected");
    return planned.error.message;
};

const plan = (when: { at?: string; cron?: string; every?: string }) =>
    planSchedule({ name: "a", prompt: "p", ...when }, new Set(), clock).unwrap();

const iso = (at: number | undefined) => at && new Date(at).toISOString();

const rejectionOf = (when: object) => rejection({ name: "a", prompt: "p", ...when });

const inNewYork = (from: string, date: string) =>
    planSchedule({ name: "a", prompt: "p", at: date }, new Set(), {
        now: Date.parse(from),
        timeZone: "America/New_York",
    }).map((planned) => iso(planned.at));

describe("planSchedule", () => {
    test("plans one-shot and repeating schedules", () => {
        expect(planSchedule({ name: "a", prompt: "p", delay: "2m" }, new Set(), clock).unwrap()).toEqual({
            prompt: "p",
            at: now + 120_000,
            everyMs: undefined,
        });
        expect(
            planSchedule({ name: "b", prompt: "p", delay: "30s", every: "1h" }, new Set(), clock).unwrap().everyMs,
        ).toBe(3_600_000);
    });

    test("rejects bad input with a message for the model", () => {
        expect(rejection({ name: "a", delay: "2m" })).toBe("add needs a prompt.");
        expect(rejection({ name: "a", prompt: " ", delay: "2m" })).toBe("add needs a prompt.");
        expect(rejection({ name: "a", prompt: "p", delay: "soon" })).toContain("invalid delay");
        expect(rejection({ name: "a", prompt: "p", delay: "31d" })).toContain("too long");
        expect(rejection({ name: "a", prompt: "p", delay: "1m", every: "often" })).toContain("invalid repeat");
        expect(rejection({ name: "a", prompt: "p", delay: "1m", every: "5s" })).toContain("at least 10s");
        expect(rejection({ name: "a", prompt: "p", delay: "1m", every: "9999d" })).toContain("at most 365 days");
        expect(rejection({ name: "a", prompt: "p", delay: "1m" }, new Set(["a"]))).toContain("already exists");
    });
});

describe("clock times", () => {
    test("reads a date and hour in the user's time zone", () => {
        expect(iso(plan({ at: "2026-12-25 17:00" }).at)).toBe("2026-12-25T11:30:00.000Z");
        // Further away than a delay may be.
        expect(iso(plan({ at: "2027-06-01T09:00", every: "1d" }).at)).toBe("2027-06-01T03:30:00.000Z");
    });

    test("reads a cron pattern in the user's time zone", () => {
        const weekdays = plan({ cron: "0 9 * * 1-5" });
        expect([iso(weekdays.at), weekdays.cron]).toEqual(["2026-12-25T03:30:00.000Z", "0 9 * * 1-5"]);
        // Friday's is followed by Monday's.
        expect(iso(nextCron("0 9 * * 1-5", weekdays.at, clock.timeZone))).toBe("2026-12-28T03:30:00.000Z");
    });

    test("keeps the hour when the clocks change", () => {
        const before = Date.parse("2027-03-13T14:00:00Z");
        expect(iso(nextCron("0 9 * * *", before, "America/New_York"))).toBe("2027-03-14T13:00:00.000Z");
    });

    test("reads a time in the second pass of the hour that repeats", () => {
        expect(inNewYork("2027-11-07T05:10:00Z", "2027-11-07 01:45").unwrap()).toBe("2027-11-07T05:45:00.000Z");
        expect(inNewYork("2027-11-07T06:10:00Z", "2027-11-07 01:45").unwrap()).toBe("2027-11-07T06:45:00.000Z");
        expect(inNewYork("2027-11-07T06:50:00Z", "2027-11-07 01:45").isErr()).toBe(true);
    });

    test("rejects what cannot happen", () => {
        expect(rejectionOf({ at: "2026-12-24 15:00" })).toContain("not a time still to come");
        expect(rejectionOf({ at: "2027-02-30 09:00" })).toContain("not a time still to come");
        expect(rejectionOf({ at: "tomorrow" })).toContain("YYYY-MM-DD HH:MM");
        expect(rejectionOf({ cron: "every day" })).toContain("invalid cron");
        expect(rejectionOf({ cron: "* * * * * *" })).toContain("invalid cron");
        expect(rejectionOf({ cron: "0 0 30 2 *" })).toContain("invalid cron");
        expect(rejectionOf({ cron: "0 9 * * *", every: "1d" })).toContain("already repeats");
        expect(rejectionOf({ cron: "0 9 * * *", delay: "1h" })).toContain("exactly one");
        expect(rejectionOf({})).toContain("exactly one");
    });
});

describe("nextOccurrence", () => {
    test("steps by one interval when on time", () => {
        expect(nextOccurrence(1000, 100, 1000)).toBe(1100);
        expect(nextOccurrence(1000, 100, 1040)).toBe(1100);
    });

    test("skips repeats missed while the process was down", () => {
        expect(nextOccurrence(1000, 100, 1350)).toBe(1400);
        // Exactly on a slot: that one is being delivered now, so the next is a full interval away.
        expect(nextOccurrence(1000, 100, 1300)).toBe(1400);
    });
});
