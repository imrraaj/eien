/* oxlint-disable typescript/no-unsafe-type-assertion -- fakes and request bodies only need the fields a test uses */
import { afterEach, describe, expect, test } from "bun:test";
import { Api } from "grammy";
import type { Message } from "grammy/types";
import { rm } from "node:fs/promises";
import { downloadAttachment } from "../../packages/telegram/src/attachments.ts";

const message = { document: { file_id: "f", file_unique_id: "u", file_name: "a.txt" } } as Message;

describe("downloadAttachment", () => {
    const servers: Array<{ stop(force: boolean): Promise<void> }> = [];
    afterEach(() => void servers.splice(0).map((server) => server.stop(true)));

    /** A Bot API where requests whose path contains `stalled` never finish. */
    function serve(stalled: string): string {
        const server = Bun.serve({
            port: 0,
            fetch(request) {
                if (!request.url.includes(stalled)) {
                    return Response.json({ ok: true, result: { file_id: "f", file_path: "docs/a.txt" } });
                }
                // The headers arrive, the body does not.
                return new Response(new ReadableStream({ start: (stream) => stream.enqueue("{") }));
            },
        });
        servers.push(server);
        return `http://localhost:${server.port}`;
    }

    async function received(part: object) {
        const root = serve("nothing stalls");
        const file = (
            await downloadAttachment(new Api("1:x", { apiRoot: root }), part as Message, `${root}/file`)
        ).unwrap();
        await rm(file!.localPath);
        return [file!.name, file!.mime];
    }

    test("names every kind of file, and trusts what Telegram says about it", async () => {
        const file = { file_id: "f", file_unique_id: "u" };
        expect(await received({ document: file })).toEqual(["document-u", "application/octet-stream"]);
        expect(await received({ photo: [{ file_id: "s", file_unique_id: "small" }, file] })).toEqual([
            "photo-u.jpg",
            "image/jpeg",
        ]);
        expect(await received({ video: file })).toEqual(["video-u.mp4", "video/mp4"]);
        expect(await received({ audio: file })).toEqual(["audio-u.mp3", "audio/mpeg"]);
        expect(await received({ voice: file })).toEqual(["voice-u.ogg", "audio/ogg"]);
        expect(await received({ video_note: file })).toEqual(["video-note-u.mp4", "video/mp4"]);
        expect(await received({ audio: { ...file, file_name: "a b.flac", mime_type: "audio/flac" } })).toEqual([
            "a_b.flac",
            "audio/flac",
        ]);
    });

    const named = async (file_name: string) =>
        (await received({ document: { file_id: "f", file_unique_id: "u", file_name } }))[0];

    test("keeps the name and extension of a file in any script, however long", async () => {
        expect(await named("报告.pdf")).toBe("报告.pdf");
        expect(await named(`${"x".repeat(130)}.pdf`)).toBe(`${"x".repeat(40)}.pdf`);
        expect(await named("../../etc/pass wd")).toBe("etc_pass_wd");
        expect(await named("..pdf")).toBe("document-u");
    });

    test("refuses a file over Telegram's limit, and an error page instead of a file", async () => {
        const big = { document: { file_id: "f", file_unique_id: "u", file_size: 21 * 1024 * 1024 } } as Message;
        const tooBig = await downloadAttachment(new Api("1:x"), big, "http://localhost:1");
        expect(tooBig.isErr() && tooBig.error.message).toContain("20 MB");

        const server = Bun.serve({
            port: 0,
            fetch: (request) =>
                request.url.includes("getFile")
                    ? Response.json({ ok: true, result: { file_id: "f", file_path: "a" } })
                    : new Response("gone", { status: 404 }),
        });
        servers.push(server);
        const root = `http://localhost:${server.port}`;
        const missing = await downloadAttachment(new Api("1:x", { apiRoot: root }), message, `${root}/file`);
        expect(missing.isErr() && missing.error.message).toBe("download failed (HTTP 404)");
    });

    for (const stalled of ["getFile", "docs/a.txt"]) {
        test(`gives up when ${stalled} stalls`, async () => {
            const root = serve(stalled);
            const result = await downloadAttachment(new Api("1:x", { apiRoot: root }), message, `${root}/file`, 100);
            expect(result.isErr() && result.error._tag).toBe("DownloadFailed");
        });
    }
});
