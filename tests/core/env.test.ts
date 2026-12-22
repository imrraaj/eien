import { expect, test } from "bun:test";
import { loadEnv } from "../../packages/core/src/index.ts";

test("empty values count as unset, for choices too", () => {
    const env = loadEnv({ LOG_LEVEL: "", SANDBOX_DRIVER: " ", SANDBOX_DOCKER_NETWORK: "" });
    expect(env).toMatchObject({ LOG_LEVEL: "info", SANDBOX_DRIVER: "docker", SANDBOX_DOCKER_NETWORK: "bridge" });
    expect(() => loadEnv({ LOG_LEVEL: "loud" })).toThrow("LOG_LEVEL");
});
