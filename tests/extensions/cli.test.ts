/* oxlint-disable typescript/await-thenable -- Bun types `rejects` matchers as void, but they return promises */
import { describe, expect, test } from "bun:test";
import { copyOrThrow, runProcess } from "../../packages/extensions/src/cli.ts";

describe("copyOrThrow", () => {
    test("throws CommandFailed with stderr on a non-zero exit", async () => {
        const copy = copyOrThrow("sh", ["-c", "echo 'no route to host' >&2; exit 3"]);
        await expect(copy).rejects.toMatchObject({ _tag: "CommandFailed", exitCode: 3, message: "no route to host" });
    });

    test("says so when the time was up, also when a child still holds the output", async () => {
        const startedAt = Date.now();
        const copy = copyOrThrow("sh", ["-c", "sleep 10 & wait"], { timeoutMs: 100 });
        await expect(copy).rejects.toMatchObject({ _tag: "CommandFailed", message: "copy timed out (exit 124)" });
        expect(Date.now() - startedAt).toBeLessThan(5000);
    });

    test("rejects when the binary is missing: a broken install, not an expected failure", async () => {
        await expect(copyOrThrow("eien-no-such-binary", [])).rejects.toMatchObject({ code: "ENOENT" });
    });
});

describe("runProcess", () => {
    test("survives a command that exits without reading its stdin", async () => {
        const errors: Array<unknown> = [];
        const onError = (error: unknown) => errors.push(error);
        process.on("uncaughtException", onError);
        try {
            const run = await runProcess("bash", ["-c", "exit 3"], { stdin: "x".repeat(5_000_000) });
            expect(run.exitCode).toBe(3);
            await Bun.sleep(50);
            expect(errors).toEqual([]);
        } finally {
            process.off("uncaughtException", onError);
        }
    });

    test("returns output within the budget unchanged", async () => {
        const run = await runProcess("bash", ["-c", "seq 1 120000"]);
        expect(run.truncated).toBe(false);
        expect(run.output).toBe(`${Array.from({ length: 120_000 }, (_, index) => index + 1).join("\n")}\n`);
    });
});
