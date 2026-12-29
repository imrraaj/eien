# Docker Sandboxes (sbx)

An optional connector for a microVM per sandbox. It needs KVM and the `sbx`
CLI on the host, and can limit network access per host name.

```bash
cp extensions/sbx/.env.example .env.sbx
./extensions/sbx/bootstrap.sh
SANDBOX_ALLOW_ALL=0 ./extensions/sbx/policy.sh   # only a curated list of hosts
bun run bot:sbx                                  # loads .env + .env.sbx
```

`bootstrap.sh` allows all hosts, unless `SANDBOX_ALLOW_ALL=0` is set: put that in
`.env.sbx` to keep the list when you run it again. Rules add up, so also check
that no global rule allows more: `sbx policy ls`.

To drop it, delete this folder, `tests/extensions/sbx.test.ts`, its line in
`tests/extensions/load.test.ts`, and the `bot:sbx` scripts in `package.json`.
