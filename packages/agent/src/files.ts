import { commandFailed, shellQuote } from "@eien/sandbox";
import type { CommandFailed, Sandbox } from "@eien/sandbox";
import { Result, TaggedError } from "better-result";
import { posix } from "node:path";
import { shorten } from "./tool-result.ts";

/** The read, write, and edit tools, built on running commands in the sandbox. */

/** A model-supplied path that is empty or has a NUL byte. */
export class InvalidPath extends TaggedError("InvalidPath")<{ message: string }> {}

/** `editText` refused to edit. */
export class EditFailed extends TaggedError("EditFailed")<{
    reason: "empty" | "not_found" | "ambiguous" | "too_large" | "not_text" | "stopped";
    message: string;
}> {}

/** Make a path absolute, with relative ones starting at the workspace root. It may be anywhere in the sandbox. */
export function resolvePath(root: string, path: string): Result<string, InvalidPath> {
    return !path || path.includes("\0")
        ? Result.err(new InvalidPath({ message: "invalid path" }))
        : Result.ok(posix.resolve(root, path));
}

interface ReadOptions {
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
}

interface ReadResult {
    path: string;
    text: string;
    startLine: number;
    /** The last line returned, before `startLine` when the file has none there; absent when the output was cut. */
    endLine?: number;
    truncated: boolean;
}

export async function readText(
    sandbox: Sandbox,
    path: string,
    options: ReadOptions = {},
): Promise<Result<ReadResult, InvalidPath | CommandFailed>> {
    const resolved = resolvePath(sandbox.root, path);
    if (resolved.isErr()) {
        return resolved;
    }
    const absolute = resolved.value;
    const start = Math.max(1, Math.trunc(options.offset ?? 1));
    const limit = Math.min(2000, Math.max(1, Math.trunc(options.limit ?? 400)));
    const end = start + limit - 1;

    const run = await sandbox.exec(
        `test -f ${shellQuote(absolute)} || { printf 'not a readable file: %s\\n' ${shellQuote(absolute)} >&2; exit 2; }; sed -n '${start},${end}p' -- ${shellQuote(absolute)}`,
        { signal: options.signal, timeoutMs: 30_000 },
    );
    if (run.exitCode !== 0) {
        return Result.err(commandFailed(run.exitCode, run.output, "read failed"));
    }

    const shown = shorten(run.output);
    // Truncated output is missing its middle, so only a complete one can be counted.
    const lines = run.output === "" ? 0 : run.output.replace(/\n$/, "").split("\n").length;
    const endLine = run.truncated ? undefined : start + lines - 1;
    return Result.ok({
        path: absolute,
        text: shown,
        startLine: start,
        endLine,
        truncated: run.truncated || shown !== run.output,
    });
}

/** Edits and writes in progress, by sandbox and path: a model may ask for several of one file at once. */
const busyFiles = new WeakMap<Sandbox, Map<string, Promise<unknown>>>();

/** Run `change` after every earlier change of the same file. */
function oneAtATime<T>(sandbox: Sandbox, absolute: string, change: () => Promise<T>): Promise<T> {
    const files = busyFiles.get(sandbox) ?? new Map<string, Promise<unknown>>();
    busyFiles.set(sandbox, files);
    const result = (files.get(absolute) ?? Promise.resolve()).then(change);
    const settled = result
        .catch(() => undefined)
        .then(() => {
            if (files.get(absolute) === settled) {
                files.delete(absolute);
            }
        });
    files.set(absolute, settled);
    return result;
}

async function save(sandbox: Sandbox, absolute: string, content: string): Promise<Result<string, CommandFailed>> {
    const run = await sandbox.exec(
        `mkdir -p -- ${shellQuote(posix.dirname(absolute))} && cat > ${shellQuote(absolute)}`,
        { stdin: content, timeoutMs: 30_000 },
    );
    if (run.exitCode !== 0) {
        return Result.err(commandFailed(run.exitCode, run.output, "write failed"));
    }
    return Result.ok(`wrote ${Buffer.byteLength(content)} bytes to ${absolute}`);
}

export async function writeText(
    sandbox: Sandbox,
    path: string,
    content: string,
): Promise<Result<string, InvalidPath | CommandFailed>> {
    const resolved = resolvePath(sandbox.root, path);
    if (resolved.isErr()) {
        return resolved;
    }
    return oneAtATime(sandbox, resolved.value, () => save(sandbox, resolved.value, content));
}

interface EditResult {
    path: string;
    line: number;
}

/** Replace exactly one occurrence: missing or ambiguous matches fail, so the model must be precise. */
export function replaceOnce(
    path: string,
    text: string,
    oldText: string,
    newText: string,
): Result<{ text: string; line: number }, EditFailed> {
    const refuse = (reason: EditFailed["reason"], message: string) => Result.err(new EditFailed({ reason, message }));
    if (!oldText) {
        return refuse("empty", "old text must not be empty");
    }
    const at = text.indexOf(oldText);
    if (at === -1) {
        return refuse("not_found", `old text not found in ${path}`);
    }
    // One character on, not past the match: overlapping matches are ambiguous too.
    if (text.includes(oldText, at + 1)) {
        return refuse(
            "ambiguous",
            `old text appears more than once in ${path}; include more context to make it unique`,
        );
    }
    const before = text.slice(0, at);
    return Result.ok({
        text: `${before}${newText}${text.slice(at + oldText.length)}`,
        line: before.split("\n").length,
    });
}

/** Printed before a file's contents: a login shell's profile may write to the same output first. */
const CONTENT_FOLLOWS = "--- eien: file contents follow ---\n";

/** Replace exactly one occurrence of `oldText` in a sandbox file. */
export async function editText(
    sandbox: Sandbox,
    path: string,
    oldText: string,
    newText: string,
    signal?: AbortSignal,
): Promise<Result<EditResult, InvalidPath | CommandFailed | EditFailed>> {
    const resolved = resolvePath(sandbox.root, path);
    if (resolved.isErr()) {
        return resolved;
    }
    const absolute = resolved.value;
    const file = shellQuote(absolute);
    const change = () =>
        Result.gen(async function* () {
            // The whole file, never a line window: what is read here is what gets written back.
            const run = await sandbox.exec(
                `test -f ${file} || { echo "not a readable file" >&2; exit 2; }; printf %s ${shellQuote(CONTENT_FOLLOWS)}; cat -- ${file}`,
                { signal, timeoutMs: 30_000 },
            );
            if (run.exitCode !== 0) {
                yield* commandFailed(run.exitCode, run.output, "read failed");
            }
            if (run.truncated) {
                yield* new EditFailed({
                    reason: "too_large",
                    message: `${absolute} is too large to edit safely (over 1 MB); use bash instead`,
                });
            }
            const [noise = "", ...rest] = run.output.split(CONTENT_FOLLOWS);
            const content = rest.length === 0 ? noise : rest.join(CONTENT_FOLLOWS);
            // What a byte that is not UTF-8 was decoded to. Writing it back would lose the byte.
            if (content.includes("\uFFFD")) {
                yield* new EditFailed({
                    reason: "not_text",
                    message: `${absolute} is not valid UTF-8; use bash instead`,
                });
            }
            const edited = yield* replaceOnce(absolute, content, oldText, newText);
            // Checked here and not passed on: a write killed halfway would leave half a file.
            if (signal?.aborted) {
                yield* new EditFailed({ reason: "stopped", message: "stopped before anything was changed" });
            }
            yield* Result.await(save(sandbox, absolute, edited.text));
            return Result.ok({ path: absolute, line: edited.line });
        });
    return oneAtATime(sandbox, absolute, change);
}
