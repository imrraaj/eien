import { expect, test } from "bun:test";
import { retryTransient } from "../../packages/telegram/src/retry.ts";

/** How long a call takes that first meets `trouble`, and how often it was made. */
async function call(trouble: () => object, baseDelayMs: number) {
    let calls = 0;
    const startedAt = Date.now();
    const transform = retryTransient(baseDelayMs);
    const previous = async () => (++calls === 1 ? trouble() : { ok: true, result: true });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields that are read
    const response = await transform(previous as never, "sendMessage", { chat_id: 1, text: "hi" });
    return { calls, ok: response.ok, ms: Date.now() - startedAt };
}

const flood = (retry_after: number) => () => ({
    ok: false,
    error_code: 429,
    description: "Too Many Requests",
    parameters: { retry_after },
});

const dropped = () => {
    throw new Error("connection reset");
};

test("waits as long as Telegram asks, but not for minutes on end", async () => {
    const waited = await call(flood(1), 1);
    expect(waited).toMatchObject({ calls: 2, ok: true });
    expect(waited.ms).toBeGreaterThanOrEqual(990);
    expect(await call(flood(301), 1)).toMatchObject({ calls: 1, ok: false });
});

test("repeats after a network error", async () => {
    expect(await call(dropped, 1)).toMatchObject({ calls: 2, ok: true });
});
