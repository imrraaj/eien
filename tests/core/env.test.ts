import { expect, test } from "bun:test";
import { loadEnv } from "../../packages/core/src/index.ts";

test("empty values count as unset, for choices too", () => {
    const env = loadEnv({ LOG_LEVEL: "", SANDBOX_DRIVER: " ", EXTENSIONS: "" });
    expect(env).toMatchObject({ LOG_LEVEL: "info", SANDBOX_DRIVER: "docker", EXTENSIONS: ["./extensions/docker"] });
    expect(() => loadEnv({ LOG_LEVEL: "loud" })).toThrow("LOG_LEVEL");
});

test("extensions are a comma-separated list", () => {
    expect(loadEnv({ EXTENSIONS: " ./a.ts, some-package ," }).EXTENSIONS).toEqual(["./a.ts", "some-package"]);
});
