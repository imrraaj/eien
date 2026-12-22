import { expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../../packages/web/src/files.ts";

test("a torn index line does not hide the other files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eien-files-"));
    try {
        const source = join(dir, "source.txt");
        await writeFile(source, "x");
        const store = new FileStore(join(dir, "store"));
        await store.add(source, "one.txt", 1);
        await appendFile(join(dir, "store", "index.jsonl"), '{"id":"torn');
        await store.add(source, "two.txt", 1);
        expect((await store.list()).map((file) => file.name)).toEqual(["two.txt", "one.txt"]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
