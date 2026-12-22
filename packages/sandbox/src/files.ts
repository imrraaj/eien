import { Result } from "better-result";
import { posix } from "node:path";
import { CommandFailed, EditFailed, InvalidPath, commandFailed } from "./errors.ts";
import { resolveInRoot } from "./paths.ts";
import { shellQuote } from "./process.ts";
import type { Sandbox } from "./types.ts";

export interface ReadOptions {
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
}

export interface ReadResult {
    path: string;
    text: string;
    startLine: number;
    /** The last line returned; before `startLine` when the file has none there. */
    endLine: number;
    truncated: boolean;
}

export async function readText(
    sandbox: Sandbox,
    path: string,
    options: ReadOptions = {},
): Promise<Result<ReadResult, InvalidPath | CommandFailed>> {
    const resolved = resolveInRoot(sandbox.root, path);
    if (resolved.isErr()) return resolved;
    const absolute = resolved.value;
    const start = Math.max(1, Math.trunc(options.offset ?? 1));
    const limit = Math.min(2_000, Math.max(1, Math.trunc(options.limit ?? 400)));
    const end = start + limit - 1;

    const run = await sandbox.exec(
        `test -f ${shellQuote(absolute)} || { echo "not a readable file: ${absolute.replaceAll('"', '\\"')}" >&2; exit 2; }; sed -n '${start},${end}p' -- ${shellQuote(absolute)}`,
        { signal: options.signal, timeoutMs: 30_000 },
    );
    if (run.exitCode !== 0) return Result.err(commandFailed(run.exitCode, run.output, "read failed"));

    // Truncated output is missing its middle, so only a complete one can be counted.
    const lines = run.output === "" ? 0 : run.output.replace(/\n$/, "").split("\n").length;
    const endLine = run.truncated ? end : start + lines - 1;
    return Result.ok({ path: absolute, text: run.output, startLine: start, endLine, truncated: run.truncated });
}

export async function writeText(
    sandbox: Sandbox,
    path: string,
    content: string,
    options: { signal?: AbortSignal } = {},
): Promise<Result<string, InvalidPath | CommandFailed>> {
    const resolved = resolveInRoot(sandbox.root, path);
    if (resolved.isErr()) return resolved;
    const absolute = resolved.value;

    const run = await sandbox.exec(
        `mkdir -p -- ${shellQuote(posix.dirname(absolute))} && cat > ${shellQuote(absolute)}`,
        {
            stdin: content,
            signal: options.signal,
            timeoutMs: 30_000,
        },
    );
    if (run.exitCode !== 0) return Result.err(commandFailed(run.exitCode, run.output, "write failed"));
    return Result.ok(`wrote ${Buffer.byteLength(content)} bytes to ${absolute}`);
}

/** Largest file `editText` rewrites; it must fit the exec capture whole. */
const MAX_EDIT_BYTES = 1_000_000;

export interface EditResult {
    path: string;
    line: number;
}

/**
 * Replace exactly one occurrence of `oldText` with `newText`.
 * Ambiguous or missing matches fail so the model must be precise.
 */
export function editText(
    sandbox: Sandbox,
    path: string,
    oldText: string,
    newText: string,
    options: { signal?: AbortSignal } = {},
): Promise<Result<EditResult, InvalidPath | CommandFailed | EditFailed>> {
    return Result.gen(async function* () {
        if (!oldText) yield* new EditFailed({ path, reason: "empty", message: "old text must not be empty" });

        // The whole file, never a line window: what is read here is what gets written back.
        const absolute = yield* resolveInRoot(sandbox.root, path);
        const file = shellQuote(absolute);
        const run = await sandbox.exec(
            `test -f ${file} || { echo "not a readable file" >&2; exit 2; }; cat -- ${file}`,
            { signal: options.signal, timeoutMs: 30_000, maxOutput: MAX_EDIT_BYTES },
        );
        if (run.exitCode !== 0) yield* commandFailed(run.exitCode, run.output, "read failed");
        if (run.truncated) {
            yield* new EditFailed({
                path: absolute,
                reason: "too_large",
                message: `${absolute} is too large to edit safely (over 1 MB); use bash instead`,
            });
        }
        const current = { path: absolute, text: run.output };

        const occurrences = current.text.split(oldText).length - 1;
        if (occurrences === 0) {
            yield* new EditFailed({
                path: current.path,
                reason: "not_found",
                message: `old text not found in ${current.path}`,
            });
        }
        if (occurrences > 1) {
            yield* new EditFailed({
                path: current.path,
                reason: "ambiguous",
                message: `old text appears ${occurrences} times in ${current.path}; include more context to make it unique`,
            });
        }

        const index = current.text.indexOf(oldText);
        const line = current.text.slice(0, index).split("\n").length;
        const updated = `${current.text.slice(0, index)}${newText}${current.text.slice(index + oldText.length)}`;
        yield* Result.await(writeText(sandbox, current.path, updated, options));
        return Result.ok({ path: current.path, line });
    });
}
