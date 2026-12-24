import { OutputCapture, commandFailed } from "@eien/sandbox";
import type { CommandFailed, CopyOptions, ExecOptions, ExecResult } from "@eien/sandbox";
import { Result } from "better-result";
import { spawn } from "node:child_process";

/** Helpers for connectors that drive a command-line tool instead of an SDK. */

export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Spawn a command, capture stdout/stderr, and report the exit
 * code. Nothing here knows what the command means.
 */
export function runProcess(bin: string, args: Array<string>, options: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });

        const output = new OutputCapture();
        let timedOut = false;
        let settled = false;

        const capture = (chunk: Buffer) => output.push(chunk);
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
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);

            resolve({ ...output.finish(), exitCode, timedOut });
        };

        child.on("error", (error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            reject(error);
        });

        child.on("close", (code) => finish(code ?? 1));

        // A command that exits before reading its input breaks the pipe; its exit code tells the story.
        child.stdin.on("error", () => undefined);
        if (options.stdin !== undefined) {
            child.stdin.end(options.stdin);
        } else {
            child.stdin.end();
        }
    });
}

/**
 * Run a copy command. A non-zero exit is `CommandFailed` carrying stderr; failing
 * to start the binary at all is a broken install and rejects.
 */
export function runCopy(
    bin: string,
    args: Array<string>,
    options: CopyOptions = {},
): Promise<Result<void, CommandFailed>> {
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

/** `runCopy` for backends, which throw their failures. */
export async function copyOrThrow(bin: string, args: Array<string>, options?: CopyOptions): Promise<void> {
    const copied = await runCopy(bin, args, options);
    if (copied.isErr()) {
        throw copied.error;
    }
}
