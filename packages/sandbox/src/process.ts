import { spawn } from "node:child_process";
import { Result } from "better-result";
import { commandFailed, type CommandFailed } from "./errors.ts";
import type { CopyOptions, ExecOptions, ExecResult } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const HALF_CAPTURE_BYTES = 524_288;
const OUTPUT_BYTES = 32_768;

/** Quote a string for safe use in a POSIX shell command. */
export function shellQuote(value: string): string {
    return `'${value.replaceAll("'", `'\\''`)}'`;
}

function truncateMiddle(text: string, limit = OUTPUT_BYTES): { text: string; truncated: boolean } {
    if (text.length <= limit) return { text, truncated: false };

    const half = Math.floor(limit / 2);
    const removed = text.length - limit;
    return {
        text: `${text.slice(0, half)}\n\n… [${removed} characters truncated] …\n\n${text.slice(-half)}`,
        truncated: true,
    };
}

/**
 * Spawn a command, capture stdout/stderr, middle-truncate, and report the exit
 * code. Shared by every backend; nothing here knows what the command means.
 */
export function runProcess(bin: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });

        // The first and the last half of the budget: errors and summaries come at the end.
        const head: Buffer[] = [];
        let headBytes = 0;
        let tail: Buffer[] = [];
        let tailBytes = 0;
        let droppedBytes = 0;
        let timedOut = false;
        let settled = false;

        const capture = (chunk: Buffer) => {
            const first = chunk.subarray(0, HALF_CAPTURE_BYTES - headBytes);
            if (first.length > 0) head.push(first);
            headBytes += first.length;

            const rest = chunk.subarray(first.length);
            if (rest.length === 0) return;
            tail.push(rest);
            tailBytes += rest.length;
            // Trim only once a whole budget is over, so each byte is copied a bounded number of times.
            if (tailBytes > 2 * HALF_CAPTURE_BYTES) trimTail();
        };

        const trimTail = () => {
            const excess = tailBytes - HALF_CAPTURE_BYTES;
            if (excess <= 0) return;
            tail = [Buffer.from(Buffer.concat(tail).subarray(excess))];
            tailBytes -= excess;
            droppedBytes += excess;
        };

        child.stdout.on("data", capture);
        child.stderr.on("data", capture);

        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);

        const onAbort = () => child.kill("SIGKILL");
        options.signal?.addEventListener("abort", onAbort, { once: true });

        const finish = (exitCode: number) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);

            trimTail();
            const gap = droppedBytes > 0 ? [Buffer.from(`\n\n… [${droppedBytes} bytes dropped] …\n\n`)] : [];
            const truncated = truncateMiddle(
                Buffer.concat([...head, ...gap, ...tail]).toString("utf8"),
                options.maxOutput,
            );
            resolve({
                output: truncated.text,
                exitCode,
                timedOut,
                truncated: truncated.truncated || droppedBytes > 0,
            });
        };

        child.on("error", (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            reject(error);
        });

        child.on("close", (code) => finish(code ?? 1));

        // A command that exits before reading its input breaks the pipe; its exit code tells the story.
        child.stdin.on("error", () => undefined);
        if (options.stdin !== undefined) child.stdin.end(options.stdin);
        else child.stdin.end();
    });
}

/**
 * Run a copy command. A non-zero exit is `CommandFailed` carrying stderr; failing
 * to start the binary at all is a broken install and rejects.
 */
export function runCopy(bin: string, args: string[], options: CopyOptions = {}): Promise<Result<void, CommandFailed>> {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });

        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });

        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        const onAbort = () => child.kill("SIGKILL");
        options.signal?.addEventListener("abort", onAbort, { once: true });

        const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
        };

        child.on("error", (error) => {
            cleanup();
            reject(error);
        });

        child.on("close", (code) => {
            cleanup();
            resolve(code === 0 ? Result.ok(undefined) : Result.err(commandFailed(code ?? 1, stderr, `${bin} failed`)));
        });
    });
}
