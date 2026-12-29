import type { Attachment } from "@eien/core";
import { Result, TaggedError } from "better-result";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { plainText } from "./markdown.ts";

/** The attachment could not be fetched from Telegram. */
export class DownloadFailed extends TaggedError("DownloadFailed")<{ message: string; cause?: unknown }> {}

type ApiSignal = NonNullable<Parameters<Api["getFile"]>[1]>;

/** A signal for one Bot API call. grammY types it after a polyfill; the native one works. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
export const timeoutSignal = (ms: number) => AbortSignal.timeout(ms) as ApiSignal & AbortSignal;

/** Bot API downloads stop at 20 MB. */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Updates are handled one at a time, so a stalled download would hold up every chat. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

const fail = (message: string) => (cause: unknown) =>
    new DownloadFailed({ message: `${message}: ${String(cause)}`, cause });

interface FileRef {
    fileId: string;
    size?: number;
    name: string;
    mime: string;
}

/** Letters of any script stay; the rest could upset a shell or a path. */
const clean = (part: string, limit: number) =>
    Array.from(part.normalize("NFC").replaceAll(/[^\p{L}\p{M}\p{N}._-]+/gu, "_"))
        .slice(0, limit)
        .join("");

/** The limits keep a name short enough for a file system in any script. */
function safeName(raw: string, fallback: string): string {
    const extension = extname(raw);
    const stem = clean(raw.slice(0, raw.length - extension.length), 40).replace(/^[._]+/, "");
    return stem ? stem + clean(extension, 12) : fallback;
}

/** What a file of each kind is called and is, unless Telegram says otherwise. */
const MEDIA = [
    ["document", "", "application/octet-stream"],
    ["photo", ".jpg", "image/jpeg"],
    ["video", ".mp4", "video/mp4"],
    ["audio", ".mp3", "audio/mpeg"],
    ["voice", ".ogg", "audio/ogg"],
    ["video_note", ".mp4", "video/mp4"],
] as const;

function fileRef(message: Message): FileRef | undefined {
    for (const [kind, extension, mime] of MEDIA) {
        // A photo comes in several sizes, the largest last.
        const file = kind === "photo" ? message.photo?.at(-1) : message[kind];
        if (file) {
            const fallback = `${kind.replace("_", "-")}-${file.file_unique_id}${extension}`;
            return {
                fileId: file.file_id,
                size: file.file_size,
                name: safeName(("file_name" in file && file.file_name) || fallback, fallback),
                mime: ("mime_type" in file && file.mime_type) || mime,
            };
        }
    }
    return undefined;
}

/** The text, caption, or formatted content of a message, whichever it carries. */
export function messageText(message: Message): string {
    return message.text ?? message.caption ?? plainText(message.rich_message?.blocks ?? []);
}

/** Download the message's attachment from `fileRoot` to a host temp file. `undefined` when it has none. */
export function downloadAttachment(
    api: Api,
    message: Message,
    fileRoot: string,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<Result<Attachment | undefined, DownloadFailed>> {
    return Result.gen(async function* () {
        const ref = fileRef(message);
        if (!ref) {
            return Result.ok(undefined);
        }
        if (ref.size !== undefined && ref.size > MAX_DOWNLOAD_BYTES) {
            yield* new DownloadFailed({ message: "Telegram only lets bots download files up to 20 MB" });
        }

        const signal = timeoutSignal(timeoutMs);
        const file = yield* Result.await(
            Result.tryPromise({
                try: () => api.getFile(ref.fileId, signal),
                catch: fail("Telegram refused the file"),
            }),
        );
        if (!file.file_path) {
            yield* new DownloadFailed({ message: "Telegram did not return a file path" });
        }

        const response = yield* Result.await(
            Result.tryPromise({
                try: () => fetch(`${fileRoot}/${file.file_path}`, { signal }),
                catch: fail("download failed"),
            }),
        );
        if (!response.ok) {
            yield* new DownloadFailed({ message: `download failed (HTTP ${response.status})` });
        }

        const localPath = join(tmpdir(), `eien-in-${randomUUID()}-${ref.name}`);
        const size = yield* Result.await(
            Result.tryPromise({
                try: async () => {
                    const bytes = new Uint8Array(await response.arrayBuffer());
                    try {
                        await writeFile(localPath, bytes);
                    } catch (error) {
                        // Nobody else knows about the part that was written.
                        await rm(localPath, { force: true });
                        throw error;
                    }
                    return bytes.length;
                },
                catch: fail("download failed"),
            }),
        );
        return Result.ok({ localPath, name: ref.name, mime: ref.mime, size });
    });
}
