/* oxlint-disable typescript/await-thenable -- Bun types `rejects` matchers as void, but they return promises */
import { expect, test } from "bun:test";
import { wrapBackend } from "../../packages/sandbox/src/backend.ts";
import type { SandboxBackend } from "../../packages/sandbox/src/types.ts";

const wrap = (backend: Partial<SandboxBackend>) =>
    wrapBackend(
        "test",
        { name: "box", root: "/work" },
        { exec: async () => ({ exitCode: 0 }), copyIn: async () => {}, copyOut: async () => {}, ...backend },
    );

/** Rejects on abort, as fetch-based SDKs do. */
const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

test("an SDK that rejects on abort still gives a result, with the output so far", async () => {
    const sandbox = wrap({
        exec: (_command, { signal, onOutput }) => {
            onOutput("partial");
            return untilAborted(signal);
        },
    });
    expect(await sandbox.exec("x", { timeoutMs: 20 })).toMatchObject({
        output: "partial",
        exitCode: 124,
        timedOut: true,
    });
    expect(await sandbox.exec("x", { signal: AbortSignal.timeout(20) })).toMatchObject({
        exitCode: 130,
        timedOut: false,
    });
});

test("streamed output is capped, so it cannot fill the host's memory", async () => {
    const run = await wrap({
        exec: async (_command, { onOutput }) => {
            for (let index = 0; index < 50; index++) {
                onOutput("x".repeat(100_000));
            }
            return { exitCode: 0 };
        },
    }).exec("x");
    expect(run.truncated).toBe(true);
    expect(run.output.length).toBeLessThan(1_100_000);
});

test("failing to run a command at all rejects", async () => {
    const sandbox = wrap({ exec: () => Promise.reject(new Error("no route")) });
    await expect(sandbox.exec("x")).rejects.toThrow("no route");
});

test("thrown copy errors and slow copies become results", async () => {
    const failed = await wrap({ copyIn: () => Promise.reject(new Error("quota")) }).copyIn("/tmp/a", "a");
    if (failed.isOk()) {
        throw new Error("expected failure");
    }
    expect(failed.error).toMatchObject({ _tag: "CommandFailed", message: "quota" });

    const slow = wrap({ copyIn: (_local, _remote, { signal }) => untilAborted(signal) });
    const late = await slow.copyIn("/tmp/a", "a", { timeoutMs: 20 });
    if (late.isOk()) {
        throw new Error("expected failure");
    }
    expect(late.error.message).toContain("timed out");
});

test("a relative workspace root is refused", () => {
    expect(() => wrap({ root: "work" })).toThrow("must be absolute");
});
