import { describe, expect, test } from "bun:test";
import { sbxExecArgs, sbxRemote } from "../../extensions/sbx/sandbox.ts";

describe("sbx backend", () => {
    test("exec enters the workspace with -w", () => {
        expect(sbxExecArgs("agent-1", "ls", "/work")).toEqual(["exec", "-w", "/work", "agent-1", "bash", "-lc", "ls"]);
    });

    test("exec omits -w without a cwd", () => {
        expect(sbxExecArgs("agent-1", "ls")).toEqual(["exec", "agent-1", "bash", "-lc", "ls"]);
    });

    test("remote paths use the sandbox prefix", () => {
        expect(sbxRemote("agent-1", "/work/a.txt")).toBe("agent-1:/work/a.txt");
    });
});
