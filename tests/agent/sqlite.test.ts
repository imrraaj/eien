import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

registerStorageConformance({ describe, expect, it }, "SQLite storage", async (use) => {
    const dir = await mkdtemp(join(tmpdir(), "eien-sqlite-"));
    const storage = await openNodeSqliteStorage(join(dir, "test.sqlite"));
    try {
        await use(storage);
    } finally {
        await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
    }
});
