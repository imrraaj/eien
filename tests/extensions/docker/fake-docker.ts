import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Runs `docker exec` commands as local processes, with the environment and signals of the real thing. A file
 * named "docker.gone" next to it means that the container was removed.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
case "$1" in
    --version) echo fake; exit ;;
    inspect)
        [ ! -e "$0.gone" ] || { echo "Error: No such object: box"; exit 1; }
        [[ "$3" == *Network* ]] && echo "true bridge eien/sandbox:local" || echo true
        exit ;;
    run) rm "$0.gone"; exit ;;
    cp)
        [[ "$2" == box:* || "$3" == box:* ]] || exit 9
        exec cp -P -- "\${2#box:}" "\${3#box:}" ;;
esac
[ ! -e "$0.gone" ] || { echo "Error response from daemon: No such container: box"; exit 1; }
shift
while true; do
    case "$1" in
        -i) shift ;;
        -w) cd "$2" 2>/dev/null; shift 2 ;;
        -e) export "$2"; shift 2 ;;
        *) break ;;
    esac
done
[ "$1" = box ] || exit 9
shift
# A process of its own: killing the CLI must not be what ends the command.
setsid --wait "$@"
`;

/** Put a `docker` for a container named "box" in `dir`. */
export async function installFakeDocker(dir: string): Promise<void> {
    await writeFile(join(dir, "docker"), FAKE_DOCKER);
    await chmod(join(dir, "docker"), 0o755);
}
