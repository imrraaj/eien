import { describe, expect, test } from "bun:test";
import { Result } from "better-result";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { DeliveryFailed } from "../../packages/core/src/index.ts";
import type { OutboundMessage } from "../../packages/core/src/index.ts";
import { exportFile, intake } from "../../packages/agent/src/transfer.ts";
import { CommandFailed } from "../../packages/sandbox/src/errors.ts";
import type { ExecResult } from "../../packages/sandbox/src/types.ts";
import { fakeSandbox, run } from "./fake-sandbox.ts";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function sandbox(reply: (command: string) => ExecResult) {
    const copiedIn: Array<string> = [];
    const fake = fakeSandbox(reply, {
        copyIn: async (_local, remote) => {
            copiedIn.push(remote);
            return Result.ok(undefined);
        },
        copyOut: async (_remote, local) => {
            await writeFile(local, "data");
            return Result.ok(undefined);
        },
    });
    return { ...fake, copiedIn };
}

const images = await createNodePhotonImages({ worker: false });
const never = async () => Result.ok(undefined);

describe("exportFile", () => {
    test("hands the copied file to the output and reports it", async () => {
        const sent: Array<OutboundMessage> = [];
        const result = await exportFile(
            sandbox(() => run("regular file|4")),
            "out/a.txt",
            "here",
            async (message) => {
                sent.push(message);
                return Result.ok(undefined);
            },
        );
        expect(result.unwrap()).toBe("sent a.txt (4 B) to the chat");
        expect(sent[0]).toMatchObject({ kind: "file", name: "a.txt", size: 4, caption: "here" });
    });

    test("hands the stop signal to the copy", async () => {
        const { signal } = new AbortController();
        const seen: Array<AbortSignal | undefined> = [];
        const box = fakeSandbox(() => run("regular file|4"), {
            copyOut: async (_remote, _local, options) => {
                seen.push(options?.signal);
                return Result.err(new CommandFailed({ exitCode: 130, output: "", message: "copy stopped" }));
            },
        });
        const result = await exportFile(box, "a.txt", undefined, never, signal);
        expect(result.isErr() && result.error.message).toBe("copy stopped");
        expect(seen).toEqual([signal]);
    });

    test("passes each failure through as a typed error", async () => {
        const malformed = await exportFile(
            sandbox(() => run("")),
            "a\0b",
            undefined,
            never,
        );
        const missing = await exportFile(
            sandbox(() => run("No such file", 1)),
            "x",
            undefined,
            never,
        );
        const directory = await exportFile(
            sandbox(() => run("directory|0")),
            "x",
            undefined,
            never,
        );
        const tooLarge = await exportFile(
            sandbox(() => run("regular file|99")),
            "x",
            undefined,
            async () => Result.err(new DeliveryFailed({ service: "test", reason: "too_large", message: "too big" })),
        );
        expect([malformed, missing, directory, tooLarge].map((result) => result.isErr() && result.error._tag)).toEqual([
            "InvalidPath",
            "CommandFailed",
            "NotAFile",
            "DeliveryFailed",
        ]);
    });
});

/** A 1x1 PNG. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("intake", () => {
    test("passes text through when there are no attachments", async () => {
        expect(
            (
                await intake(
                    sandbox(() => run("")),
                    "hi",
                    [],
                    images,
                )
            ).unwrap(),
        ).toEqual({ text: "hi", images: [] });
    });

    test("copies attachments, describes them, and deletes the host copies", async () => {
        const local = join(tmpdir(), `eien-intake-${Date.now()}.txt`);
        await writeFile(local, "x");
        const box = sandbox(() => run(""));
        const message = (
            await intake(box, "", [{ localPath: local, name: "a.txt", mime: "text/plain", size: 1 }], images)
        ).unwrap();

        expect(message.text).toStartWith("The user sent this without instructions.");
        expect(message.text).toContain("/work/uploads/");
        expect(message.images).toEqual([]);
        expect(box.copiedIn[0]).toEndWith("-a.txt");
        expect(existsSync(local)).toBe(false);
    });

    test("shows an image to the model as well, and only stores a broken one", async () => {
        const good = join(tmpdir(), `eien-intake-${Date.now()}.png`);
        const broken = join(tmpdir(), `eien-intake-broken-${Date.now()}.png`);
        await writeFile(good, Buffer.from(PIXEL, "base64"));
        await writeFile(broken, "not a picture");
        const box = sandbox(() => run(""));
        const files = [good, broken].map((localPath) => ({ localPath, name: "a.png", mime: "image/png", size: 70 }));
        const message = (await intake(box, "what is this?", files, images)).unwrap();

        expect(message.images).toEqual([{ type: "image", data: PIXEL, mimeType: "image/png" }]);
        expect(message.text.match(/attached file saved/g)).toHaveLength(2);
        expect(box.copiedIn).toHaveLength(2);
    });

    test("reports a failed mkdir and still deletes the host copies", async () => {
        const local = join(tmpdir(), `eien-intake-fail-${Date.now()}.txt`);
        await writeFile(local, "x");
        const result = await intake(
            sandbox(() => run("read-only", 1)),
            "hi",
            [{ localPath: local, name: "a.txt", mime: "text/plain", size: 1 }],
            images,
        );
        expect(result.isErr() && result.error._tag).toBe("CommandFailed");
        expect(existsSync(local)).toBe(false);
    });
});
