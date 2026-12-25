import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { editText, readText, resolvePath, writeText } from "../../packages/agent/src/files.ts";
import { shorten } from "../../packages/agent/src/tool-result.ts";
import { runProcess } from "../../packages/extensions/src/cli.ts";
import { wrapBackend } from "../../packages/sandbox/src/backend.ts";
import { tempDir } from "../temp-dir.ts";
import { fakeSandbox, run } from "./fake-sandbox.ts";

const resolved = (path: string) => resolvePath("/work", path).unwrap();

const lines = async (output: string, truncated = false) => {
    const sandbox = fakeSandbox(() => ({ ...run(output), truncated }));
    const read = (await readText(sandbox, "x", { offset: 10, limit: 50 })).unwrap();
    return [read.startLine, read.endLine];
};

const dir = tempDir();
/** Runs commands for real, in `dir`. */
const local = fakeSandbox(undefined, {
    root: dir,
    exec: (command, options) => wrapped.exec(command, options),
});
const wrapped = wrapBackend(
    "local",
    { name: "local", root: dir },
    {
        exec: (command, options) => runProcess("bash", ["-c", command], options),
        copyIn: async () => {},
        copyOut: async () => {},
    },
);

describe("file helpers", () => {
    test("resolvePath starts relative paths at the root and leaves absolute ones alone", () => {
        expect(resolved("repo/../notes.txt")).toBe("/work/notes.txt");
        expect(resolved("/tmp/chart.png")).toBe("/tmp/chart.png");
        expect(resolved("../tmp/chart.png")).toBe("/tmp/chart.png");
        expect(resolvePath("/work", "").isErr()).toBe(true);
    });

    test("readText resolves against the sandbox root", async () => {
        const sandbox = fakeSandbox(() => run("one\ntwo\n"));
        const result = (await readText(sandbox, "notes.txt")).unwrap();

        expect(result.path).toBe("/work/notes.txt");
        expect(result.text).toBe("one\ntwo\n");
        expect([result.startLine, result.endLine]).toEqual([1, 2]);
        expect(sandbox.calls[0]?.command).toContain("'/work/notes.txt'");
    });

    test("readText reports the lines it returned, not the ones asked for", async () => {
        expect(await lines("a\nb\nno newline")).toEqual([10, 12]);
        expect(await lines("\n")).toEqual([10, 10]);
        expect(await lines("")).toEqual([10, 9]);
        expect(await lines("a\n… cut …\nz", true)).toEqual([10, undefined]);
    });

    test("readText shortens a long excerpt but counts all its lines", async () => {
        const sandbox = fakeSandbox(() => run(`${"x".repeat(99)}\n`.repeat(1000)));
        const read = (await readText(sandbox, "x", { limit: 1000 })).unwrap();
        expect(read.text.length).toBeLessThan(33_000);
        expect(read).toMatchObject({ endLine: 1000, truncated: true });
    });

    test("shorten keeps both ends", () => {
        expect(shorten("short")).toBe("short");
        const text = shorten(`FIRST${"x".repeat(100_000)}LAST`);
        expect(text.length).toBeLessThan(33_000);
        expect(text.startsWith("FIRST")).toBe(true);
        expect(text.endsWith("LAST")).toBe(true);
    });

    test("readText rejects a malformed path before running anything", async () => {
        const sandbox = fakeSandbox();
        const result = await readText(sandbox, "a\0b");
        expect(result.isErr() && result.error._tag).toBe("InvalidPath");
        expect(sandbox.calls).toHaveLength(0);
    });

    test("readText reports a failing command with its output", async () => {
        const sandbox = fakeSandbox(() => ({ ...run("not a readable file: /work/x\n"), exitCode: 2 }));
        const result = await readText(sandbox, "x");
        expect(result.isErr() && result.error).toMatchObject({
            _tag: "CommandFailed",
            exitCode: 2,
            message: "not a readable file: /work/x",
        });
    });

    test("writeText sends content on stdin", async () => {
        const sandbox = fakeSandbox();
        (await writeText(sandbox, "dir/a.txt", "hello")).unwrap();

        expect(sandbox.calls[0]?.command).toContain("mkdir -p -- '/work/dir'");
        expect(sandbox.calls[0]?.command).toContain("cat > '/work/dir/a.txt'");
        expect(sandbox.calls[0]?.options?.stdin).toBe("hello");
    });

    test("editText replaces exactly one occurrence", async () => {
        const sandbox = fakeSandbox((command) => (command.includes("cat --") ? run("a\nold\nb\n") : run()));
        const result = (await editText(sandbox, "f.txt", "old", "new")).unwrap();

        expect(result).toEqual({ line: 2, path: "/work/f.txt" });
        expect(sandbox.calls.at(-1)?.options?.stdin).toBe("a\nnew\nb\n");
    });

    test("editText keeps every line of a long file", async () => {
        const lines = Array.from({ length: 6000 }, (_, index) => `line number ${index}`);
        await writeFile(join(dir, "long.txt"), lines.join("\n"));
        (await editText(local, "long.txt", "line number 5000\n", "changed\n")).unwrap();
        lines[5000] = "changed";
        expect(await readFile(join(dir, "long.txt"), "utf8")).toBe(lines.join("\n"));
    });

    test("edits of one file at the same time all land", async () => {
        await writeFile(join(dir, "busy.txt"), "a\nb\nc\nd\n");
        const edits = await Promise.all(
            ["a", "b", "c", "d"].map((letter) => editText(local, "busy.txt", `${letter}\n`, `${letter}!\n`)),
        );
        expect(edits.every((edit) => edit.isOk())).toBe(true);
        expect(await readFile(join(dir, "busy.txt"), "utf8")).toBe("a!\nb!\nc!\nd!\n");
    });

    test("editText leaves a file alone that it cannot write back whole", async () => {
        const big = `start\n${"x".repeat(1_200_000)}\n`;
        const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
        await writeFile(join(dir, "big.txt"), big);
        await writeFile(join(dir, "latin.txt"), latin);
        const tooLarge = await editText(local, "big.txt", "start", "begin");
        const notText = await editText(local, "latin.txt", "caf", "tea");
        expect(tooLarge.isErr() && tooLarge.error).toMatchObject({ reason: "too_large" });
        expect(notText.isErr() && notText.error).toMatchObject({ reason: "not_text" });
        expect(await readFile(join(dir, "big.txt"), "utf8")).toBe(big);
        expect(await readFile(join(dir, "latin.txt"))).toEqual(latin);
    });

    test("editText ignores what a login shell prints first", async () => {
        const sandbox = fakeSandbox(undefined, {
            root: dir,
            exec: (command, options) => wrapped.exec(`echo welcome; ${command}`, options),
        });
        await writeFile(join(dir, "noise.txt"), "old\n");
        (await editText(sandbox, "noise.txt", "old", "new")).unwrap();
        expect(await readFile(join(dir, "noise.txt"), "utf8")).toBe("new\n");
    });

    test("editText does not write once stopped", async () => {
        const stop = new AbortController();
        const sandbox = fakeSandbox((command) => {
            stop.abort();
            return run(command.includes("cat --") ? "old\n" : "");
        });
        const result = await editText(sandbox, "f.txt", "old", "new", stop.signal);
        expect(result.isErr() && result.error).toMatchObject({ reason: "stopped" });
        expect(sandbox.calls).toHaveLength(1);
    });

    test("a missing path is reported as it is, not run", async () => {
        const result = await readText(local, "$(touch pwned)`touch pwned`");
        expect(result.isErr() && result.error.message).toBe(
            `not a readable file: ${dir}/$(touch pwned)\`touch pwned\``,
        );
        expect(existsSync(join(dir, "pwned"))).toBe(false);
    });

    test("editText refuses ambiguous matches", async () => {
        const sandbox = fakeSandbox((command) => (command.includes("cat --") ? run("old\nold\n") : run()));
        const result = await editText(sandbox, "f.txt", "old", "new");
        expect(result.isErr() && result.error).toMatchObject({ _tag: "EditFailed", reason: "ambiguous" });
        expect(sandbox.calls).toHaveLength(1);
        const overlapping = await editText(
            fakeSandbox(() => run("aaa\n")),
            "f.txt",
            "aa",
            "b",
        );
        expect(overlapping.isErr() && overlapping.error).toMatchObject({ reason: "ambiguous" });
    });

    test("editText refuses missing and empty text without writing", async () => {
        const sandbox = fakeSandbox((command) => (command.includes("cat --") ? run("abc\n") : run()));
        const missing = await editText(sandbox, "f.txt", "zzz", "new");
        const empty = await editText(sandbox, "f.txt", "", "new");
        expect(missing.isErr() && missing.error).toMatchObject({ _tag: "EditFailed", reason: "not_found" });
        expect(empty.isErr() && empty.error).toMatchObject({ _tag: "EditFailed", reason: "empty" });
        expect(sandbox.calls.every((call) => call.options?.stdin === undefined)).toBe(true);
    });
});
