import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editText, readText, writeText } from "../../packages/agent/src/files.ts";
import { shellQuote } from "../../packages/sandbox/src/index.ts";
import type { Sandbox } from "../../packages/sandbox/src/index.ts";

const TEST_TIMEOUT_MS = 60_000;

const BEATS = 100;
/** Writes a line ten times a second, so a command that is still running shows. Ends by itself after ten seconds. */
const beatInto = (file: string) => `for i in $(seq ${BEATS}); do echo $i >> ${file}; sleep 0.1; done`;

/** What eien needs from any sandbox driver. Works in a directory of its own under the workspace root. */
export function describeSandbox(name: string, open: () => Promise<Sandbox>): void {
    describe(`${name} sandbox`, () => {
        let sandbox: Sandbox;
        let work: string;
        let host: string;

        beforeAll(async () => {
            host = await mkdtemp(join(tmpdir(), "eien-conformance-"));
            sandbox = await open();
            work = `${sandbox.root}/eien-conformance-${crypto.randomUUID()}`;
            const made = await sandbox.exec(`mkdir -p ${shellQuote(work)}`);
            if (made.exitCode !== 0) {
                throw new Error(`could not create ${work}: ${made.output}`);
            }
        }, TEST_TIMEOUT_MS);
        afterAll(async () => {
            if (work) {
                await sandbox.exec(`rm -rf -- ${shellQuote(work)}`);
            }
            await sandbox?.close?.();
            await rm(host, { recursive: true, force: true });
        }, TEST_TIMEOUT_MS);

        const check = (title: string, run: () => Promise<void>) => test.concurrent(title, run, TEST_TIMEOUT_MS);

        check("reports output from both streams and the exit code", async () => {
            const run = await sandbox.exec("echo out; echo err >&2; exit 3");
            expect(run).toMatchObject({ exitCode: 3, timedOut: false, truncated: false });
            expect(run.output).toContain("out\n");
            expect(run.output).toContain("err\n");
        });

        check("runs bash, in the workspace root unless told otherwise", async () => {
            expect((await sandbox.exec('[[ -n "$BASH_VERSION" ]] && pwd -P')).exitCode).toBe(0);
            const same = await sandbox.exec(`[ . -ef ${shellQuote(sandbox.root)} ]`);
            expect(same.exitCode).toBe(0);
            expect((await sandbox.exec("basename $PWD", { cwd: work })).output.trim()).toBe(work.replace(/.*\//, ""));
        });

        check("passes stdin, and closes it when there is none", async () => {
            const text = "línea 1\n$HOME `x` 'q'\n".repeat(5000);
            expect((await sandbox.exec("wc -c", { stdin: text })).output.trim()).toBe(String(Buffer.byteLength(text)));
            expect(await sandbox.exec("cat", { timeoutMs: 10_000 })).toMatchObject({ output: "", timedOut: false });
        });

        check("caps very long output but keeps both ends", async () => {
            const run = await sandbox.exec("echo FIRST; seq 1 400000; echo LAST");
            expect(run.truncated).toBe(true);
            expect(run.output.length).toBeLessThan(1_200_000);
            expect(run.output.startsWith("FIRST\n")).toBe(true);
            expect(run.output.endsWith("LAST\n")).toBe(true);
        });

        const beats = async (file: string) => (await sandbox.exec(`cat ${file} 2>/dev/null | wc -l`)).output.trim();
        /** Stopped early, and stopped for real: not run to its end, and not still running. */
        const expectStopped = async (file: string) => {
            const before = await beats(file);
            expect(Number(before)).toBeLessThan(BEATS);
            await Bun.sleep(500);
            expect(await beats(file)).toBe(before);
        };

        check("ends a command when its time is up", async () => {
            const file = shellQuote(`${work}/timeout-beats`);
            const run = await sandbox.exec(beatInto(file), { timeoutMs: 1000 });
            expect(run.timedOut).toBe(true);
            expect(run.exitCode).not.toBe(0);
            await expectStopped(file);
        });

        check("kills the command itself when aborted", async () => {
            const file = shellQuote(`${work}/abort-beats`);
            const abort = new AbortController();
            const running = sandbox.exec(beatInto(file), { signal: abort.signal });
            while ((await beats(file)) === "0") {
                await Bun.sleep(20);
            }
            abort.abort();
            const run = await running;
            expect(run.exitCode).not.toBe(0);
            expect(run.timedOut).toBe(false);
            await expectStopped(file);
        });

        const meet = (mine: string, other: string) =>
            sandbox.exec(`touch ${mine}; until [ -e ${other} ]; do sleep 0.1; done`, {
                cwd: work,
                timeoutMs: 15_000,
            });

        check("runs commands at the same time", async () => {
            // Each waits for the other, so running them in turn would time out.
            const runs = await Promise.all([meet("a", "b"), meet("b", "a")]);
            expect(runs.map((run) => run.exitCode)).toEqual([0, 0]);
        });

        check("copies binary files in and out unchanged", async () => {
            const bytes = crypto.getRandomValues(new Uint8Array(50_000));
            const remote = `${work}/a file's name.bin`;
            await writeFile(join(host, "in"), bytes);
            expect((await sandbox.copyIn(join(host, "in"), remote)).isOk()).toBe(true);
            expect((await sandbox.copyOut(remote, join(host, "new", "out"))).isOk()).toBe(true);
            expect(new Uint8Array(await readFile(join(host, "new", "out")))).toEqual(bytes);
        });

        check("reports a failed copy", async () => {
            expect((await sandbox.copyOut(`${work}/missing`, join(host, "missing"))).isErr()).toBe(true);
        });

        check("copies files from outside the workspace", async () => {
            const remote = `/tmp/eien-conformance-${crypto.randomUUID()}`;
            await sandbox.exec(`echo outside > ${remote}`);
            expect((await sandbox.copyOut(remote, join(host, "outside"))).isOk()).toBe(true);
            expect(await readFile(join(host, "outside"), "utf8")).toBe("outside\n");
            await sandbox.exec(`rm -f ${remote}`);
        });

        check("supports the file tools", async () => {
            const path = `${work}/deep/er/notes.txt`;
            expect((await writeText(sandbox, path, "one\ntwo\n")).isOk()).toBe(true);
            expect((await editText(sandbox, path, "two", "2")).isOk()).toBe(true);
            expect((await readText(sandbox, path)).unwrap().text).toBe("one\n2\n");
        });
    });
}
