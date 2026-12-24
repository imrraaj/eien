import type { Attachment } from "@eien/core";
import { Result, TaggedError } from "better-result";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plainText } from "./markdown.ts";

/** The attachment could not be fetched from Telegram. */
export class DownloadFailed extends TaggedError("DownloadFailed")<{ message: string; cause?: unknown }> {}

/** grammY types its signal after a polyfill; the native one works. */
type ApiSignal = Parameters<Api["getFile"]>[1];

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

function safeName(raw: string, fallback: string): string {
    const cleaned = raw
        .replaceAll(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^[._]+/, "")
        .slice(0, 120);
    return cleaned || fallback;
}

function fileRef(message: Message): FileRef | undefined {
    if (message.document) {
        const { file_id, file_size, file_name, file_unique_id, mime_type } = message.document;
        return {
            fileId: file_id,
            size: file_size,
            name: safeName(file_name ?? `document-${file_unique_id}`, "document"),
            mime: mime_type ?? "application/octet-stream",
        };
    }
    const photo = message.photo?.at(-1);
    if (photo) {
        return {
            fileId: photo.file_id,
            size: photo.file_size,
            name: `photo-${photo.file_unique_id}.jpg`,
            mime: "image/jpeg",
        };
    }
    if (message.video) {
        const { file_id, file_size, file_name, file_unique_id, mime_type } = message.video;
        return {
            fileId: file_id,
            size: file_size,
            name: safeName(file_name ?? `video-${file_unique_id}.mp4`, "video.mp4"),
            mime: mime_type ?? "video/mp4",
        };
    }
    if (message.audio) {
        const { file_id, file_size, file_name, file_unique_id, mime_type } = message.audio;
        return {
            fileId: file_id,
            size: file_size,
            name: safeName(file_name ?? `audio-${file_unique_id}.mp3`, "audio.mp3"),
            mime: mime_type ?? "audio/mpeg",
        };
    }
    if (message.voice) {
        const { file_id, file_size, file_unique_id, mime_type } = message.voice;
        return {
            fileId: file_id,
            size: file_size,
            name: `voice-${file_unique_id}.ogg`,
            mime: mime_type ?? "audio/ogg",
        };
    }
    if (message.video_note) {
        const { file_id, file_size, file_unique_id } = message.video_note;
        return { fileId: file_id, size: file_size, name: `video-note-${file_unique_id}.mp4`, mime: "video/mp4" };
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

        const signal = AbortSignal.timeout(timeoutMs);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see ApiSignal
        const apiSignal = signal as ApiSignal;
        const file = yield* Result.await(
            Result.tryPromise({
                try: () => api.getFile(ref.fileId, apiSignal),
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
                    await writeFile(localPath, bytes);
                    return bytes.length;
                },
                catch: fail("download failed"),
            }),
        );
        return Result.ok({ localPath, name: ref.name, mime: ref.mime, size });
    });
}
