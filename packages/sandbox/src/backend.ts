import { errorText } from "@eien/core";
import { Result } from "better-result";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { CommandFailed, commandFailed } from "./errors.ts";
import { OutputCapture } from "./capture.ts";
import type {
    BackendCopyOptions,
    CopyOptions,
    ExecOptions,
    ExecResult,
    Sandbox,
    SandboxBackend,
    SandboxContext,
} from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a backend may take to stop once told to; after this its answer is no longer awaited. */
const STOP_GRACE_MS = 10_000;
/** What `timeout` and an interrupted shell exit with. */
const TIMEOUT_EXIT = 124;
const STOPPED_EXIT = 130;

interface Ended<T> {
    /** Missing when the backend threw, or did not answer, after being stopped. */
    value?: T;
    stopped?: "timeout" | "abort";
}

/** Run one backend call; stop it when the time is up (unless the backend does that) or the caller aborts. */
async function bounded<T>(
    call: (signal: AbortSignal) => Promise<T>,
    options: { timeoutMs: number; signal?: AbortSignal; handlesTimeout?: boolean },
): Promise<Ended<T>> {
    const controller = new AbortController();
    const abandoned = Promise.withResolvers<undefined>();
    let stopped: Ended<T>["stopped"];
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: "timeout" | "abort") => {
        if (stopped) {
            return;
        }
        stopped = reason;
        grace = setTimeout(() => abandoned.resolve(undefined), STOP_GRACE_MS);
        controller.abort();
    };

    const onAbort = () => stop("abort");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = options.handlesTimeout ? undefined : setTimeout(() => stop("timeout"), options.timeoutMs);
    try {
        const value = await Promise.race([call(controller.signal), abandoned.promise]);
        return { value, stopped };
    } catch (error) {
        // SDKs reject when aborted; that is the answer we asked for.
        if (stopped) {
            return { stopped };
        }
        throw error;
    } finally {
        clearTimeout(timer);
        clearTimeout(grace);
        options.signal?.removeEventListener("abort", onAbort);
    }
}

/** Turn a driver's backend into the sandbox the agent uses. */
export function wrapBackend(
    driver: string,
    defaults: Pick<SandboxContext, "name" | "root">,
    backend: SandboxBackend,
): Sandbox {
    const root = backend.root ?? defaults.root;
    if (!root.startsWith("/")) {
        throw new Error(`sandbox workspace root must be absolute: ${root}`);
    }
    const { handlesTimeout } = backend;

    async function exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
        options.signal?.throwIfAborted();
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const capture = new OutputCapture();
        const { value, stopped } = await bounded(
            (signal) =>
                backend.exec(command, {
                    cwd: options.cwd ?? root,
                    timeoutMs,
                    signal,
                    stdin: options.stdin,
                    onOutput: (chunk) => capture.push(Buffer.from(chunk)),
                }),
            { timeoutMs, signal: options.signal, handlesTimeout },
        );

        const timedOut = stopped === "timeout" || value?.timedOut === true;
        const exitCode = value?.exitCode ?? (timedOut ? TIMEOUT_EXIT : STOPPED_EXIT);
        if (value?.output !== undefined) {
            return { output: value.output, truncated: value.truncated === true, exitCode, timedOut };
        }
        return { ...capture.finish(), exitCode, timedOut };
    }

    async function copy(
        remotePath: string,
        options: CopyOptions,
        call: (options: BackendCopyOptions) => Promise<void>,
    ): Promise<Result<void, CommandFailed>> {
        if (options.signal?.aborted) {
            return Result.err(commandFailed(STOPPED_EXIT, "", "copy stopped"));
        }

        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        try {
            const { stopped } = await bounded((signal) => call({ timeoutMs, signal }), {
                timeoutMs,
                signal: options.signal,
                handlesTimeout,
            });
            if (stopped === "timeout") {
                return Result.err(commandFailed(TIMEOUT_EXIT, "", "copy timed out"));
            }
            if (stopped === "abort") {
                return Result.err(commandFailed(STOPPED_EXIT, "", "copy stopped"));
            }
            return Result.ok(undefined);
        } catch (error) {
            return Result.err(
                CommandFailed.is(error) ? error : commandFailed(1, errorText(error), `copy of ${remotePath} failed`),
            );
        }
    }

    return {
        driver,
        name: backend.name ?? defaults.name,
        root,
        manual: backend.manual,
        exec,
        copyIn: (localPath, remotePath, options = {}) =>
            copy(remotePath, options, (bounds) => backend.copyIn(localPath, remotePath, bounds)),
        copyOut: (remotePath, localPath, options = {}) =>
            copy(remotePath, options, async (bounds) => {
                await mkdir(dirname(localPath), { recursive: true });
                await backend.copyOut(remotePath, localPath, bounds);
            }),
        close: async () => backend.close?.(),
    };
}
