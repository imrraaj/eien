import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { formatBytes } from "@eien/core";
import type { Attachment, DeliveryFailed, OutboundMessage } from "@eien/core";
import { commandFailed, shellQuote } from "@eien/sandbox";
import type { CommandFailed, Sandbox } from "@eien/sandbox";
import { Result, TaggedError } from "better-result";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolvePath } from "./files.ts";
import type { InvalidPath } from "./files.ts";

/** Moving files between the host and the sandbox, in both directions. */

/** `send_file` pointed at something that is not a regular file. */
export class NotAFile extends TaggedError("NotAFile")<{ path: string; message: string }> {}

/** `send_file` from a conversation no chat owns (subagents report through their parent). */
export class NoChat extends TaggedError("NoChat")<{ message: string }> {}

/** Stat a path inside the sandbox. */
async function statSandboxFile(
    sandbox: Sandbox,
    remotePath: string,
): Promise<Result<{ type: string; size: number }, CommandFailed>> {
    const run = await sandbox.exec(`stat -Lc '%F|%s' -- ${shellQuote(remotePath)}`, { timeoutMs: 15_000 });
    if (run.exitCode !== 0) {
        return Result.err(commandFailed(run.exitCode, run.output, `cannot stat ${remotePath}`));
    }

    const [rawType, rawSize] = run.output.trim().split("|");
    const size = Number(rawSize);
    return Result.ok({ type: (rawType ?? "").toLowerCase(), size: Number.isFinite(size) ? size : 0 });
}

/** Create a directory (and parents) inside the sandbox. */
async function makeSandboxDir(sandbox: Sandbox, dir: string): Promise<Result<void, CommandFailed>> {
    const run = await sandbox.exec(`mkdir -p -- ${shellQuote(dir)}`, { timeoutMs: 15_000 });
    return run.exitCode === 0
        ? Result.ok(undefined)
        : Result.err(commandFailed(run.exitCode, run.output, `could not create ${dir}`));
}

/** Formats the image processor decodes. */
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]);
/** Decoding needs many times the file's size in memory; a larger image is only stored. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ImageBlock {
    type: "image";
    data: string;
    mimeType: string;
}

/** What the model gets for one user message. */
export interface Intake {
    text: string;
    /** The attached images it can look at, in order. */
    images: Array<ImageBlock>;
}

/** The attachment as the model can see it; undefined when it is no image, or one that cannot be decoded. */
async function toImage(file: Attachment, processor: ImageProcessor): Promise<ImageBlock | undefined> {
    if (!IMAGE_TYPES.has(file.mime) || file.size > MAX_IMAGE_BYTES) {
        return undefined;
    }
    try {
        const image = await processor.prepare(await readFile(file.localPath), file.mime, DEFAULT_IMAGE_LIMITS);
        return image && { type: "image", data: image.data, mimeType: image.mimeType };
    } catch {
        // The file is in the sandbox all the same, and the message says where.
        return undefined;
    }
}

/**
 * Copy attachments into `<root>/uploads` and return what the model sees: the user's text plus a
 * note per file, and the images themselves. The host copies are deleted either way.
 */
export async function intake(
    sandbox: Sandbox,
    text: string,
    attachments: ReadonlyArray<Attachment>,
    processor: ImageProcessor,
): Promise<Result<Intake, CommandFailed>> {
    if (attachments.length === 0) {
        return Result.ok({ text, images: [] });
    }
    const dir = `${sandbox.root.replace(/\/+$/, "")}/uploads`;

    try {
        return await Result.gen(async function* () {
            yield* Result.await(makeSandboxDir(sandbox, dir));
            const notes: Array<string> = [];
            const images: Array<ImageBlock> = [];
            for (const [index, file] of attachments.entries()) {
                const remote = `${dir}/${Date.now().toString(36)}-${index}-${file.name}`;
                yield* Result.await(sandbox.copyIn(file.localPath, remote));
                notes.push(
                    `[attached file saved in the sandbox: ${remote} (${file.name}, ${file.mime}, ${formatBytes(file.size)})]`,
                );
                const image = await toImage(file, processor);
                if (image) {
                    images.push(image);
                }
            }
            return Result.ok({
                text: [text || "The user sent this without instructions.", ...notes].join("\n\n"),
                images,
            });
        });
    } finally {
        await Promise.all(attachments.map((file) => rm(file.localPath, { force: true }).catch(() => undefined)));
    }
}

/** Copy a sandbox file to a host temp file, hand it to `send`, then clean up. Returns a note for the model. */
export function exportFile(
    sandbox: Sandbox,
    path: string,
    caption: string | undefined,
    send: (message: OutboundMessage) => Promise<Result<void, DeliveryFailed>>,
): Promise<Result<string, InvalidPath | CommandFailed | NotAFile | DeliveryFailed>> {
    return Result.gen(async function* () {
        const remotePath = yield* resolvePath(sandbox.root, path);
        const info = yield* Result.await(statSandboxFile(sandbox, remotePath));
        if (!info.type.includes("regular")) {
            yield* new NotAFile({ path: remotePath, message: `${remotePath} is not a regular file (${info.type})` });
        }

        const dir = await mkdtemp(join(tmpdir(), "eien-out-"));
        try {
            const name = basename(remotePath) || "file";
            const localPath = join(dir, name);
            yield* Result.await(sandbox.copyOut(remotePath, localPath));
            yield* Result.await(send({ kind: "file", localPath, name, size: info.size, caption }));
            return Result.ok(`sent ${name} (${formatBytes(info.size)}) to the chat`);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
    });
}
