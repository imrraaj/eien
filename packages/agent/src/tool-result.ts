import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Result } from "better-result";

/** Longest command output or file excerpt the model is shown. */
const MAX_SHOWN_CHARS = 32_768;

/** Cut the middle out of long text: errors and summaries come at the end. */
export function shorten(text: string): string {
    if (text.length <= MAX_SHOWN_CHARS) {
        return text;
    }
    const half = MAX_SHOWN_CHARS / 2;
    const removed = text.length - MAX_SHOWN_CHARS;
    return `${text.slice(0, half)}\n\n… [${removed} characters truncated] …\n\n${text.slice(-half)}`;
}

export function toolResult(text: string, isError = false): ToolExecutionResult {
    return { output: [{ type: "text", text }], isError };
}

/**
 * The one place an expected failure becomes something the model reads: a tool error
 * carrying the error's message. Unexpected exceptions still throw, and pi-durable
 * reports them as tool errors on its own.
 */
export function fromResult(result: Result<string, { message: string }>): ToolExecutionResult {
    return result.match({
        ok: (text) => toolResult(text),
        err: (error) => toolResult(shorten(error.message), true),
    });
}
