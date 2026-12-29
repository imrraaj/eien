import { describe, expect, test } from "bun:test";
import { Placeholders } from "../../packages/telegram/src/placeholders.ts";

describe("Placeholders", () => {
    test("a direct reply claims its own placeholder, not the one of the run in flight", () => {
        const pending = new Placeholders();
        pending.add("c", "run", 1);
        pending.admit("c", "run");
        pending.add("c", "too-long", 2);

        expect(pending.take("c", "a-command")).toBeUndefined();
        expect(pending.take("c", "too-long")).toBe(2);
        expect(pending.take("c", "run")).toBe(1);
        expect(pending.take("c", "run")).toBeUndefined();
    });

    test("cleanup claims accepted requests only, and none twice", () => {
        const pending = new Placeholders();
        for (const [index, request] of ["a", "b", "preparing"].entries()) {
            pending.add("c", request, index + 1);
        }
        pending.add("d", "other chat", 4);
        pending.admit("c", "a");
        pending.admit("c", "b");
        pending.take("c", "a");
        expect(pending.takeAdmitted("c")).toEqual([2]);
        expect(pending.takeAdmitted("c")).toEqual([]);
        expect(pending.takeAll()).toEqual([
            ["c", 3],
            ["d", 4],
        ]);
        expect(pending.take("d", "other chat")).toBeUndefined();
    });
});
