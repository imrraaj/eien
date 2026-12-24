import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, loadEnv } from "../../packages/core/src/index.ts";
import { loadExtensions } from "../../packages/extensions/src/index.ts";
import { SandboxRegistry } from "../../packages/sandbox/src/index.ts";
import type { Sandbox } from "../../packages/sandbox/src/index.ts";
import { describeSandbox } from "./conformance.ts";
import { installFakeDocker } from "./docker/fake-docker.ts";

const log = createLogger({ level: "warn" });
const dir = mkdtempSync(join(tmpdir(), "eien-drivers-"));
const path = process.env.PATH;
afterAll(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
});

async function open(driver: string, name: string, root: string, extensions: Array<string>): Promise<Sandbox> {
    const sandboxes = new SandboxRegistry();
    await loadExtensions(extensions, { sandboxes, baseDir: process.cwd(), log });
    return sandboxes.create(driver, { name, root, env: process.env, stateDir: join(dir, "state", driver), log });
}

// A real driver, on request: CONFORMANCE_DRIVER=instabox EXTENSIONS=./extensions/instabox.ts bun test conformance
const requested = process.env.CONFORMANCE_DRIVER;
if (requested) {
    const extensions = loadEnv().EXTENSIONS;
    describeSandbox(requested, () =>
        open(requested, process.env.SBX_NAME ?? "eien-conformance", process.env.SBX_WORKDIR ?? "/work", extensions),
    );
} else {
    describeSandbox("extension", () => open("local", "box", dir, [join(import.meta.dir, "fixtures/local.ts")]));
    describeSandbox("docker (fake CLI)", async () => {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        await installFakeDocker(bin);
        process.env.PATH = `${bin}:${path}`;
        return open("docker", "box", dir, ["./extensions/docker"]);
    });
}
