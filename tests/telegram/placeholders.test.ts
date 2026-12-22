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
        expect(pending.takeAnswered("c")).toBe(1);
    });

    test("answers claim accepted requests in order and never one still being prepared", () => {
        const pending = new Placeholders();
        pending.add("c", "a", 1);
        pending.add("c", "b", 2);
        expect(pending.takeAnswered("c")).toBeUndefined();
        pending.admit("c", "a");
        pending.admit("c", "b");
        expect(pending.takeAnswered("c")).toBe(1);
        expect(pending.takeAnswered("c")).toBe(2);
        expect(pending.takeAnswered("c")).toBeUndefined();
    });

    test("cleanup only sees accepted requests and notices ones claimed meanwhile", () => {
        const pending = new Placeholders();
        pending.add("c", "a", 1);
        pending.add("c", "b", 2);
        pending.add("c", "preparing", 3);
        pending.admit("c", "a");
        pending.admit("c", "b");
        expect(pending.admitted("c")).toEqual([1, 2]);
        pending.take("c", "a");
        expect(pending.drop("c", 1)).toBe(false);
        expect(pending.drop("c", 2)).toBe(true);
        expect(pending.take("c", "preparing")).toBe(3);
    });
});
