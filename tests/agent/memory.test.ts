import { describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tempDir } from "../temp-dir.ts";
import { MemoryStore } from "../../packages/agent/src/memory.ts";

const dir = tempDir();
const store = (limit = 1024) => new MemoryStore(join(dir, `${randomUUID()}.md`), limit);

describe("MemoryStore", () => {
    test("a missing file is empty memory", async () => {
        expect((await store().read()).unwrap()).toBe("");
    });

    test("append adds a newline between entries and keeps both", async () => {
        const memory = store();
        (await memory.write("first")).unwrap();
        (await memory.write("second")).unwrap();

        expect((await memory.read()).unwrap()).toBe("first\nsecond");
    });

    test("replace rewrites the whole file", async () => {
        const memory = store();
        (await memory.write("old")).unwrap();
        (await memory.write("new", "replace")).unwrap();

        expect((await memory.read()).unwrap()).toBe("new");
    });

    test("memory_replace updates exactly one occurrence", async () => {
        const memory = store();
        (await memory.write("alpha\nbeta\nalpha")).unwrap();
        const result = (await memory.replace("beta", "BETA")).unwrap();

        expect(result).toContain(":2");
        expect((await memory.read()).unwrap()).toBe("alpha\nBETA\nalpha");
    });

    test("memory_replace refuses empty, missing, and ambiguous matches", async () => {
        const memory = store();
        (await memory.write("same\nsame")).unwrap();

        const empty = await memory.replace("", "x");
        const missing = await memory.replace("nope", "x");
        const ambiguous = await memory.replace("same", "x");

        expect(empty.isErr() && empty.error._tag).toBe("EditFailed");
        expect(missing.isErr() && missing.error._tag === "EditFailed" && missing.error.reason).toBe("not_found");
        expect(ambiguous.isErr() && ambiguous.error._tag === "EditFailed" && ambiguous.error.reason).toBe("ambiguous");
    });

    test("writes beyond the limit are refused without changing the file", async () => {
        const memory = store(8);
        (await memory.write("1234")).unwrap();
        const result = await memory.write("56789");

        expect(result.isErr() && result.error._tag).toBe("MemoryFull");
        expect((await memory.read()).unwrap()).toBe("1234");
    });

    test("a file over the limit can be trimmed one rule at a time", async () => {
        const memory = store(8);
        await writeFile(memory.path, "one\ntwo\nthree\nfour");
        expect((await memory.replace("three\n", "")).isOk()).toBe(true);
        const grown = await memory.replace("two", "twenty");
        expect(grown.isErr() && grown.error._tag).toBe("MemoryFull");
        expect((await memory.read()).unwrap()).toBe("one\ntwo\nfour");
    });

    test("writes through a symlink and keeps it", async () => {
        const memory = store();
        const target = `${memory.path}.real`;
        await writeFile(target, "first");
        await symlink(target, memory.path);
        (await memory.write("second")).unwrap();
        expect(await readFile(target, "utf8")).toBe("first\nsecond");
        expect((await lstat(memory.path)).isSymbolicLink()).toBe(true);
    });

    test("a file that cannot be read is an error, and is not overwritten", async () => {
        const memory = store();
        await mkdir(memory.path);
        expect((await memory.read()).isErr()).toBe(true);
        expect((await memory.write("new")).isErr()).toBe(true);
        expect((await stat(memory.path)).isDirectory()).toBe(true);
    });

    test("concurrent appends are serialized", async () => {
        const memory = store();
        await Promise.all(Array.from({ length: 20 }, (_, index) => memory.write(`line-${index}`)));

        const text = (await memory.read()).unwrap();
        const lines = text.split("\n");
        expect(lines).toHaveLength(20);
        expect(new Set(lines).size).toBe(20);
    });

    test("the file is private to the gateway user", async () => {
        const memory = store();
        (await memory.write("secret-ish")).unwrap();

        expect((await stat(memory.path)).mode & 0o777).toBe(0o600);
        expect(await readFile(memory.path, "utf8")).toBe("secret-ish");
    });
});
