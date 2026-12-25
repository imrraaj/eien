import { expect, test } from "bun:test";
import { loadEnv } from "../../packages/core/src/index.ts";

test("empty values count as unset, for choices too", () => {
    const env = loadEnv({ LOG_LEVEL: "", SANDBOX_DRIVER: " ", EXTENSIONS: "" });
    expect(env).toMatchObject({ LOG_LEVEL: "info", SANDBOX_DRIVER: "docker", EXTENSIONS: ["./extensions/docker"] });
    expect(() => loadEnv({ LOG_LEVEL: "loud" })).toThrow("LOG_LEVEL");
});

test("an endpoint must be an http(s) URL", () => {
    expect(loadEnv({ LLM_BASE_URL: " https://x.test/v1 " }).LLM_BASE_URL).toBe("https://x.test/v1");
    expect(() => loadEnv({ LLM_BASE_URL: "127.0.0.1:1/v1" })).toThrow("LLM_BASE_URL: must be an http(s) URL");
    expect(() => loadEnv({ LLM_BASE_URL: "localhost:1/v1" })).toThrow("LLM_BASE_URL: must be an http(s) URL");
});

test("extensions are a comma-separated list", () => {
    expect(loadEnv({ EXTENSIONS: " ./a.ts, some-package ," }).EXTENSIONS).toEqual(["./a.ts", "some-package"]);
});
