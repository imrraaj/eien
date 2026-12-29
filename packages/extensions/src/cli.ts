import { OutputCapture, commandFailed } from "@eien/sandbox";
import type { CopyOptions, ExecOptions, ExecResult } from "@eien/sandbox";
import { spawn } from "node:child_process";

/** Helpers for connectors that drive a command-line tool instead of an SDK. */

export const DEFAULT_TIMEOUT_MS = 120_000;
/** How long output may still arrive after the command was killed. */
const PIPE_GRACE_MS = 1000;

/**
 * Spawn a command, capture stdout/stderr, and report the exit
 * code. Nothing here knows what the command means.
 */
export function runProcess(bin: string, args: Array<string>, options: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });

        const output = new OutputCapture();
        let timedOut = false;

        const capture = (chunk: Buffer) => output.push(chunk);
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);

        const kill = () => {
            child.kill("SIGKILL");
            // A process it left behind may hold the pipes open; do not wait for that one.
            setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
            }, PIPE_GRACE_MS).unref();
        };
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
        }, timeoutMs);

        const onAbort = () => kill();
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
            onAbort();
        }

        const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
        };

        // Settling twice is harmless: only the first counts.
        child.on("error", (error) => {
            cleanup();
            reject(error);
        });

        child.on("close", (code) => {
            cleanup();
            resolve({ ...output.finish(), exitCode: code ?? 1, timedOut });
        });

        // A command that exits before reading its input breaks the pipe; its exit code tells the story.
        child.stdin.on("error", () => undefined);
        child.stdin.end(options.stdin);
    });
}

/** Run a copy command for a backend. Failures are thrown, as `CommandFailed` when the command did run. */
export async function copyOrThrow(bin: string, args: Array<string>, options?: CopyOptions): Promise<void> {
    const run = await runProcess(bin, args, options);
    if (run.timedOut) {
        throw commandFailed(124, "", "copy timed out");
    }
    if (run.exitCode !== 0) {
        throw commandFailed(run.exitCode, run.output, `${bin} failed`);
    }
}
