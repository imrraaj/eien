import { describe, expect, test } from "bun:test";
import {
    MAX_INJECTED_MEMORY_BYTES,
    buildInstructions,
    loadSoul,
    operatingManual,
    workerManual,
} from "../../packages/agent/src/prompt.ts";

describe("system prompt", () => {
    test("ships the persona separately from the operating manual", async () => {
        const soul = await loadSoul();
        expect(soul).toContain("You are eien");
        expect(soul).not.toContain("## Environment");
    });

    test("orders base, memory, then the service hint", () => {
        const prompt = buildInstructions("PERSONA\n\nMANUAL", "TELEGRAM", "likes Bun");

        expect(prompt.indexOf("PERSONA")).toBeLessThan(prompt.indexOf("## Memory contents"));
        expect(prompt).toContain("<memory>\nlikes Bun\n</memory>");
        expect(prompt).toContain("## This chat\nTELEGRAM");
        expect(prompt.indexOf("</memory>")).toBeLessThan(prompt.indexOf("## This chat"));
    });

    test("omits the memory block when memory is empty", () => {
        expect(buildInstructions("BASE", "HINT", "  ")).not.toContain("## Memory contents");
    });

    test("caps the injected memory without halving a character, and points at memory_read", () => {
        const prompt = buildInstructions("BASE", undefined, `x${"é".repeat(MAX_INJECTED_MEMORY_BYTES)}`);
        expect(prompt).toContain("memory truncated; call memory_read");
        expect(prompt).not.toContain("\uFFFD");
        expect(Buffer.byteLength(prompt)).toBeLessThan(MAX_INJECTED_MEMORY_BYTES + 200);
    });

    test("tells workers about the sandbox, but not about tools and contents they lack", () => {
        const worker = workerManual("box", "/work", "SANDBOX NOTES");
        expect(worker).toContain("SANDBOX NOTES");
        expect(worker).not.toContain("## Memory");
        expect(worker).not.toContain("## Scheduling");
        expect(operatingManual("box", "/work", "SANDBOX NOTES")).toStartWith(worker);
    });
});
