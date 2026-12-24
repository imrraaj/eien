import { describe, expect, test } from "bun:test";
import { Result } from "better-result";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editText, readText, resolvePath, writeText } from "../../packages/agent/src/files.ts";
import { shorten } from "../../packages/agent/src/tool-result.ts";
import { runProcess } from "../../packages/extensions/src/cli.ts";
import type { CopyOptions, ExecOptions, ExecResult, Sandbox } from "../../packages/sandbox/src/types.ts";

const ok = (output = ""): ExecResult => ({
    output,
    exitCode: 0,
    timedOut: false,
    truncated: false,
});

class FakeSandbox implements Sandbox {
    readonly driver = "fake";
    readonly name = "fake";
    readonly root = "/work";
    readonly calls: Array<{ command: string; options?: ExecOptions }> = [];

    constructor(private readonly reply: (command: string) => ExecResult = () => ok()) {}

    async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
        this.calls.push({ command, options });
        return this.reply(command);
    }

    async copyIn(_local: string, _remote: string, _options?: CopyOptions) {
        return Result.ok(undefined);
    }
    async copyOut(_remote: string, _local: string, _options?: CopyOptions) {
        return Result.ok(undefined);
    }
}

describe("file helpers", () => {
    test("resolvePath starts relative paths at the root and leaves absolute ones alone", () => {
        const resolved = (path: string) => resolvePath("/work", path).unwrap();
        expect(resolved("repo/../notes.txt")).toBe("/work/notes.txt");
        expect(resolved("/tmp/chart.png")).toBe("/tmp/chart.png");
        expect(resolved("../tmp/chart.png")).toBe("/tmp/chart.png");
        expect(resolvePath("/work", "").isErr()).toBe(true);
    });

    test("readText resolves against the sandbox root", async () => {
        const sandbox = new FakeSandbox(() => ok("one\ntwo\n"));
        const result = (await readText(sandbox, "notes.txt")).unwrap();

        expect(result.path).toBe("/work/notes.txt");
        expect(result.text).toBe("one\ntwo\n");
        expect([result.startLine, result.endLine]).toEqual([1, 2]);
        expect(sandbox.calls[0]?.command).toContain("'/work/notes.txt'");
    });

    test("readText reports the lines it returned, not the ones asked for", async () => {
        const lines = async (output: string, truncated = false) => {
            const sandbox = new FakeSandbox(() => ({ ...ok(output), truncated }));
            const read = (await readText(sandbox, "x", { offset: 10, limit: 50 })).unwrap();
            return [read.startLine, read.endLine];
        };
        expect(await lines("a\nb\nno newline")).toEqual([10, 12]);
        expect(await lines("\n")).toEqual([10, 10]);
        expect(await lines("")).toEqual([10, 9]);
        expect(await lines("a\n… cut …\nz", true)).toEqual([10, 59]);
    });

    test("readText shortens a long excerpt but counts all its lines", async () => {
        const sandbox = new FakeSandbox(() => ok(`${"x".repeat(99)}\n`.repeat(1_000)));
        const read = (await readText(sandbox, "x", { limit: 1_000 })).unwrap();
        expect(read.text.length).toBeLessThan(33_000);
        expect(read).toMatchObject({ endLine: 1_000, truncated: true });
    });

    test("shorten keeps both ends", () => {
        expect(shorten("short")).toBe("short");
        const text = shorten(`FIRST${"x".repeat(100_000)}LAST`);
        expect(text.length).toBeLessThan(33_000);
        expect(text.startsWith("FIRST")).toBe(true);
        expect(text.endsWith("LAST")).toBe(true);
    });

    test("readText rejects a malformed path before running anything", async () => {
        const sandbox = new FakeSandbox();
        const result = await readText(sandbox, "a\0b");
        expect(result.isErr() && result.error._tag).toBe("InvalidPath");
        expect(sandbox.calls).toHaveLength(0);
    });

    test("readText reports a failing command with its output", async () => {
        const sandbox = new FakeSandbox(() => ({ ...ok("not a readable file: /work/x\n"), exitCode: 2 }));
        const result = await readText(sandbox, "x");
        if (result.isOk()) throw new Error("expected failure");
        expect(result.error).toMatchObject({
            _tag: "CommandFailed",
            exitCode: 2,
            message: "not a readable file: /work/x",
        });
    });

    test("writeText sends content on stdin", async () => {
        const sandbox = new FakeSandbox();
        (await writeText(sandbox, "dir/a.txt", "hello")).unwrap();

        expect(sandbox.calls[0]?.command).toContain("mkdir -p -- '/work/dir'");
        expect(sandbox.calls[0]?.command).toContain("cat > '/work/dir/a.txt'");
        expect(sandbox.calls[0]?.options?.stdin).toBe("hello");
    });

    test("editText replaces exactly one occurrence", async () => {
        const sandbox = new FakeSandbox((command) => (command.includes("cat --") ? ok("a\nold\nb\n") : ok()));
        const result = (await editText(sandbox, "f.txt", "old", "new")).unwrap();

        expect(result).toEqual({ line: 2, path: "/work/f.txt" });
        expect(sandbox.calls.at(-1)?.options?.stdin).toBe("a\nnew\nb\n");
    });

    test("editText keeps every line of a long file", async () => {
        const dir = await mkdtemp(join(tmpdir(), "eien-edit-"));
        try {
            const lines = Array.from({ length: 6_000 }, (_, index) => `line number ${index}`);
            await writeFile(join(dir, "long.txt"), lines.join("\n"));
            const sandbox: Sandbox = {
                driver: "local",
                name: "local",
                root: dir,
                exec: (command, options) => runProcess("bash", ["-c", command], options),
                copyIn: async () => Result.ok(undefined),
                copyOut: async () => Result.ok(undefined),
            };
            (await editText(sandbox, "long.txt", "line number 5000\n", "changed\n")).unwrap();
            lines[5_000] = "changed";
            expect(await readFile(join(dir, "long.txt"), "utf8")).toBe(lines.join("\n"));
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("editText refuses ambiguous matches", async () => {
        const sandbox = new FakeSandbox((command) => (command.includes("cat --") ? ok("old\nold\n") : ok()));
        const result = await editText(sandbox, "f.txt", "old", "new");
        if (result.isOk()) throw new Error("expected failure");
        expect(result.error).toMatchObject({ _tag: "EditFailed", reason: "ambiguous" });
        expect(sandbox.calls).toHaveLength(1);
    });

    test("editText refuses missing and empty text without writing", async () => {
        const sandbox = new FakeSandbox((command) => (command.includes("cat --") ? ok("abc\n") : ok()));
        const missing = await editText(sandbox, "f.txt", "zzz", "new");
        const empty = await editText(sandbox, "f.txt", "", "new");
        expect(missing.isErr() && missing.error).toMatchObject({ _tag: "EditFailed", reason: "not_found" });
        expect(empty.isErr() && empty.error).toMatchObject({ _tag: "EditFailed", reason: "empty" });
        expect(sandbox.calls.every((call) => call.options?.stdin === undefined)).toBe(true);
    });
});
