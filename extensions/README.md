# Extensions

Connectors between eien and a sandbox. Nothing in `packages/` imports them.

| Folder                        | Sandbox                                |
| ----------------------------- | -------------------------------------- |
| [`docker/`](docker/README.md) | long-lived local container (default)   |
| [`sbx/`](sbx/README.md)       | Docker Sandboxes microVM, on KVM hosts |

## Writing a connector

A connector is a TypeScript module whose default export receives an `ExtensionAPI`
(`packages/extensions/src/index.ts`). `connect` stands for the service's SDK:

```ts
import type { ExtensionAPI } from "@eien/extensions";

export default function (eien: ExtensionAPI) {
  eien.registerSandbox("myservice", async ({ name, env, stateDir }) => {
    const box = await connect(name, env.MYSERVICE_API_KEY);
    return {
      manual: "Debian with python3 and git. The clock is UTC.",
      exec: async (command, { cwd, stdin, signal }) => {
        const run = await box.run(command, { cwd, stdin, signal });
        return { exitCode: run.exitCode, output: run.output };
      },
      copyIn: (localPath, remotePath) => box.upload(localPath, remotePath),
      copyOut: (remotePath, localPath) => box.download(remotePath, localPath),
    };
  });
}
```

```bash
EXTENSIONS=./extensions/myservice.ts
SANDBOX_DRIVER=myservice
```

The `SandboxBackend` type documents the contract. The gateway adds timeouts
and caps streamed output; the driver must kill the command when
`signal` aborts, throw on failure, and reconnect to the same sandbox after a
restart (keep its ID in `stateDir`). `manual` tells the model what is installed.

Check a driver against a real sandbox with the shared test suite:

```bash
CONFORMANCE_DRIVER=myservice EXTENSIONS=./extensions/myservice.ts bun test conformance
```

Extensions run on the host with the gateway's privileges, including its API
keys and bot token. Only what `EXTENSIONS` lists is loaded. `deploy/setup.sh`
sets up Docker
only.

For a service with a command-line tool instead of an SDK, `@eien/extensions`
also exports `runProcess` and `copyOrThrow`; `sbx/sandbox.ts` is a short example.
Extensions outside this repo can import types only, and get `shellQuote` from
the `eien` argument.
