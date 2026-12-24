/* oxlint-disable typescript/no-unsafe-type-assertion -- fakes and request bodies only need the fields a test uses */
import { afterEach, describe, expect, test } from "bun:test";
import { Api } from "grammy";
import type { Message } from "grammy/types";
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

    for (const stalled of ["getFile", "docs/a.txt"]) {
        test(`gives up when ${stalled} stalls`, async () => {
            const root = serve(stalled);
            const result = await downloadAttachment(new Api("1:x", { apiRoot: root }), message, `${root}/file`, 100);
            expect(result.isErr() && result.error._tag).toBe("DownloadFailed");
        });
    }
});
