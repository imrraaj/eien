/* oxlint-disable typescript/await-thenable -- Bun types `rejects` matchers as void, but they return promises */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../../packages/core/src/index.ts";
import { loadExtensions } from "../../packages/extensions/src/index.ts";
import { SandboxRegistry } from "../../packages/sandbox/src/index.ts";

const log = createLogger({ sink: () => undefined });
const load = async (...specifiers: Array<string>) => {
    const sandboxes = new SandboxRegistry();
    await loadExtensions(specifiers, { sandboxes, baseDir: import.meta.dir, log });
    return sandboxes;
};

let dir: string;
beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "eien-extensions-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

test("an extension adds a sandbox driver, with a state directory of its own", async () => {
    const stateDir = join(dir, "state", "local");
    const sandboxes = await load("./fixtures/local.ts");
    const sandbox = await sandboxes.create("local", { name: "box", root: dir, env: {}, stateDir, log });

    expect(sandbox).toMatchObject({ driver: "local", name: "box-local", root: dir, manual: "A local shell." });
    expect((await stat(stateDir)).isDirectory()).toBe(true);
    expect((await sandbox.exec("echo hi")).output).toBe("hi\n");
});

test("an extension that cannot be loaded stops startup and is named", async () => {
    await expect(load("./fixtures/missing.ts")).rejects.toThrow("./fixtures/missing.ts");
    await expect(load("./fixtures/no-default.ts")).rejects.toThrow("no default export");
    await expect(load("./fixtures/local.ts", "./fixtures/local.ts")).rejects.toThrow("already registered");
});

test("an unknown driver lists the available ones", async () => {
    const context = { name: "box", root: "/work", env: {}, stateDir: dir, log };
    const sandboxes = await load("../../extensions/docker", "../../extensions/sbx");
    await expect(sandboxes.create("instabox", context)).rejects.toThrow("available: docker, sbx");
});
