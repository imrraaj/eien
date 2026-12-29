import type { ExtensionAPI } from "@eien/extensions";
import { DockerSandbox, dockerOptions } from "./sandbox.ts";

export default function (eien: ExtensionAPI): void {
    eien.registerSandbox(
        "docker",
        ({ name, root, env, log }) => new DockerSandbox({ name, root, docker: dockerOptions(env), log }),
    );
}
