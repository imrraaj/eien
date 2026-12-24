import type { ExtensionAPI } from "@eien/extensions";
import { SbxSandbox } from "./sandbox.ts";

export default function (eien: ExtensionAPI): void {
    eien.registerSandbox("sbx", ({ name, root }) => new SbxSandbox({ name, root }));
}
