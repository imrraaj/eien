# Deployment

For the `contabo` server, follow [DEPLOYMENT.md](DEPLOYMENT.md) instead: the
scripts here do not support its snap Docker.

`deploy/setup.sh` installs Docker if needed, installs dependencies, builds the
image and container, writes `/etc/systemd/system/eien.service`, and starts the
gateway as the invoking user. Run it again after an update or a change of
settings: it restarts the gateway. The unit loads `.env`, then `.env.docker`, then
`/var/lib/eien/runtime.env`. It gets Docker socket access through
`SupplementaryGroups=docker`. It needs Debian/Ubuntu-style `apt`, `systemd`,
Docker, and `bun`. No inbound ports are opened: Telegram uses long polling.

```bash
sudo ./deploy/setup.sh
./deploy/down.sh        # stops the gateway; the sandbox container is kept
journalctl -u eien -f
```

For a model server on the same VPS, `LLM_BASE_URL=http://127.0.0.1:9931/v1`
works because the gateway runs on the host.
