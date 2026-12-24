import { GrammyError } from "grammy";
import type { Transformer } from "grammy";

/** Waits of 1, 2, 4, ... seconds: about two minutes in all. */
const ATTEMPTS = 8;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60_000;
/** A flood limit longer than this is not worth holding the chat for. */
const MAX_FLOOD_WAIT_MS = 5 * 60_000;

/**
 * Repeat calls that failed for a passing reason: a rate limit, a Telegram server error, or the
 * network. If only the response was lost the message arrives twice, which beats not at all.
 */
export function retryTransient(baseDelayMs = BASE_DELAY_MS): Transformer {
    return async (previous, method, payload, signal) => {
        for (let attempt = 1; ; attempt += 1) {
            const last = attempt >= ATTEMPTS;
            let wait = Math.min(MAX_DELAY_MS, baseDelayMs * 2 ** (attempt - 1));
            try {
                const response = await previous(method, payload, signal);
                if (response.ok || last || (response.error_code !== 429 && response.error_code < 500)) {
                    return response;
                }
                const flood = response.parameters?.retry_after;
                if (flood !== undefined) {
                    wait = flood * 1000;
                }
                if (wait > MAX_FLOOD_WAIT_MS) {
                    return response;
                }
            } catch (error) {
                if (last || signal?.aborted) {
                    throw error;
                }
            }
            await new Promise((resolve) => {
                setTimeout(resolve, wait);
            });
        }
    };
}

/** True when Telegram refused the request itself, such as broken markup; repeating it cannot help. */
export function isRejected(error: unknown): boolean {
    return error instanceof GrammyError && error.error_code === 400;
}
