import { describe, expect, test } from "bun:test";
import { addressKey, parseAddressKey } from "../../packages/core/src/address.ts";

describe("addresses", () => {
    test("round-trip, keeping colons in the chat part", () => {
        const address = { service: "web", chat: "user:42" };
        expect(parseAddressKey(addressKey(address))).toEqual(address);
    });

    test("reject keys without both parts", () => {
        expect(parseAddressKey("telegram")).toBeUndefined();
        expect(parseAddressKey(":1")).toBeUndefined();
        expect(parseAddressKey("telegram:")).toBeUndefined();
    });
});
