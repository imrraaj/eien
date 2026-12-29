import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, lstat, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SbxSandbox, sbxExecArgs } from "../../extensions/sbx/sandbox.ts";
import { tempDir } from "../temp-dir.ts";

const dir = tempDir();
const { PATH } = process.env;

/** Runs commands as local processes; every call is written to "log". */
const FAKE = `#!/usr/bin/env bash
echo "$*" >> "${dir}/log"
case "$1" in
    cp) exec cp -P -- "\${2#box:}" "\${3#box:}" ;;
esac
shift
[ "$1" != -i ] || shift
cd "$2" && [ "$3" = box ] || exit 9
shift 3
exec "$@"
`;

beforeAll(async () => {
    await writeFile(join(dir, "sbx"), FAKE);
    await chmod(join(dir, "sbx"), 0o755);
    process.env.PATH = `${dir}:${PATH}`;
});
afterAll(() => void (process.env.PATH = PATH));

test("exec enters the workspace, limits the time there, and keeps stdin open only for a payload", () => {
    const limit = ["timeout", "--signal=TERM", "--kill-after=5s", "30s"];
    const args = ["-w", "/work", "agent-1", ...limit, "bash", "-lc", "ls"];
    expect(sbxExecArgs("agent-1", "ls", "/work", 30, false)).toEqual(["exec", ...args]);
    expect(sbxExecArgs("agent-1", "ls", "/work", 30, true)).toEqual(["exec", "-i", ...args]);
});

test("a command is ended in the sandbox when its time is up", async () => {
    const sandbox = new SbxSandbox("box");
    const slow = await sandbox.exec("echo started; sleep 20", { cwd: dir, timeoutMs: 1000 });
    expect(slow).toMatchObject({ timedOut: true, exitCode: 124, output: "started\n" });
    const own = await sandbox.exec("cat; exit 124", { cwd: dir, timeoutMs: 20_000, stdin: "payload" });
    expect(own).toMatchObject({ timedOut: false, exitCode: 124, output: "payload" });
});

test("a copy out follows links and cleans up in the sandbox", async () => {
    const sandbox = new SbxSandbox("box");
    await writeFile(join(dir, "target"), "data");
    await symlink(join(dir, "target"), join(dir, "link"));
    await sandbox.copyOut(join(dir, "link"), join(dir, "out"), {});
    expect((await lstat(join(dir, "out"))).isFile()).toBe(true);
    const temp = /eien-out-[\w-]+/.exec(await readFile(join(dir, "log"), "utf8"))![0];
    expect(await readdir("/tmp")).not.toContain(temp);
});
