import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A temp directory for the tests of the calling file or `describe`, deleted after them. */
export function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "eien-test-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
