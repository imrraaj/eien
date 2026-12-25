# Docker sandbox

The default connector. `image/Dockerfile` builds a small Debian
image with the toolchain, Node 22, and optionally agent-browser with Chrome. The
gateway starts one long-lived container (`SBX_NAME`, default `agent-1`) and runs
each command as `docker exec -w /work <container> bash -lc ...`.

The container is the persistent part. Files live in its writable layer and
background processes, including agent-browser's Chrome and dev servers, keep
running between tool calls. The container runs as the unprivileged `agent`
user, with all capabilities dropped, `no-new-privileges`, and a 1 GB
`/dev/shm`.

```bash
./extensions/docker/bootstrap.sh                    # reads .env.docker, builds, creates
INSTALL_BROWSER=0 ./extensions/docker/bootstrap.sh  # smaller image, no Chrome
RECREATE=1 ./extensions/docker/bootstrap.sh         # replace container (destroys /work)
bun run bot:docker                        # loads .env + .env.docker
```

Network access is Docker's bridge by default (`SANDBOX_DOCKER_NETWORK=bridge`);
set it to `none` to isolate the sandbox. Network and image apply when the
container is created: `RECREATE=1` changes them for an existing one, and the
gateway warns while they differ. There is no per-host allowlist like
`sbx policy`; use a firewall or the `sbx` backend if you need that. `/work` is
inside the container, not a host mount: stopping or restarting the gateway
keeps it, but `RECREATE=1` or `docker rm` loses it.

Docker shares the host kernel. It is a good fit for a single-user personal
agent; do not expose it to hostile users. The gateway needs the Docker socket,
which is root-equivalent on the host.
