# Run ACP with Docker

The quickest way to run ACP on your computer. You need
[Docker Desktop](https://www.docker.com/products/docker-desktop/) (macOS,
Windows) or Docker Engine (Linux).

## 1. Start it

```bash
git clone https://github.com/henryuks129/agent-control-plane.git
cd agent-control-plane
docker compose up -d
```

The first run builds the image, which takes a minute or two. Then open the
link ACP prints:

```bash
docker compose logs acp
```

Click the line that starts `acp: open ACP in your browser`. ACP in a
container cannot see which user on your computer a browser belongs to, so
that link opens it, once, within 15 minutes. For a new link, for example
for another browser, run:

```bash
docker compose exec acp acp open
```

## 2. Check it is healthy

```bash
docker compose ps
```

The `STATUS` column says `healthy` once ACP answers on `/healthz`. Docker
checks this every 30 seconds.

## 3. Add settings (optional)

ACP runs without any settings. To change how it is reached, create a file
called `.env` next to `compose.yaml`:

| Setting | What it does | Default |
|---|---|---|
| `ACP_ALLOWED_HOSTS` | Extra names ACP answers to, comma-separated, for example the name you reach it by on a private network. `localhost` and any numeric address always work | empty |
| `ACP_PUBLIC_BASE_URL` | The address people open when ACP is behind a proxy, for example `https://acp.example.com`. Changes made from pages on it are accepted even when the proxy rewrites the Host. The Host the proxy sends must still be allowed: a numeric address such as `127.0.0.1` always is, and a name such as `acp` (a Compose service) must be added to `ACP_ALLOWED_HOSTS`. A proxy that keeps the public Host sends that name, such as `acp.example.com`, so it must be allowed too: setting this to the public address allows it, or add the name to `ACP_ALLOWED_HOSTS` | empty |

Then restart: `docker compose up -d`.

Inside Docker, ACP's data folder, port and address are fixed by
`compose.yaml` and ignore `ACP_DATA_DIR`, `ACP_WORKTREE_DIR`,
`ACP_UI_HOST` and `ACP_UI_PORT` from `.env`. Those settings are for running
ACP without Docker.

Outside Docker, acp reads only `ACP_UI_PORT`, `ACP_SESSION_LIMIT`,
`ACP_OLLAMA_URL` and `ACP_LMSTUDIO_URL` from a `.env` in the folder it
starts in, because that folder may be a repository someone else wrote. Set
`ACP_ALLOWED_HOSTS`, `ACP_PUBLIC_BASE_URL` and the other settings in your
shell instead; acp names any it ignored when it starts. In Docker the table
above still works: Compose itself passes `.env` to the container.

`.env` stays on your computer. It is listed in `.gitignore` and
`.dockerignore`, so it is never committed or copied into the image.

## 4. Stop, update, remove

| To | Run |
|---|---|
| Stop | `docker compose down` |
| See logs | `docker compose logs -f` |
| Update | `git pull && docker compose up -d --build` |
| Delete all ACP data | `docker compose down -v` (cannot be undone) |

## How the container is locked down

- **Only your computer can reach it.** The port is bound to `127.0.0.1`. Do
  not change this unless you put something with sign-in in front of ACP.
- **Browser request checks.** ACP answers only requests sent to
  `localhost`, a numeric address or a name in `ACP_ALLOWED_HOSTS`. Changes
  require JSON and a supplied foreign `Origin` is refused. Requests without
  an `Origin` can pass these checks: they are not caller authentication.
  Keep the listener private. Direct local installations connect a browser
  automatically; containers ask for `docker compose exec acp acp open`, and
  reverse-proxy requests open the read-only sample preview. Opening
  the preview does not give access to the container's agents or files.
- **Runs as a normal user**, not root, with every Linux capability dropped
  and no way to gain new privileges.
- **Read-only file system.** ACP can write only to its data volume
  (`/var/lib/acp`) and to `/tmp`.
- **Data survives restarts** in the `acp-data` volume.

### Removing legacy sign-in data

The new server does not use the old GitHub sign-in tables. Opening ACP preserves them so an ordinary command does not silently destroy rollback data. Stop all older ACP servers and workers before upgrading. Once you have decided to remove those credentials permanently, run `docker compose run --rm --no-deps acp node dist/src/cli/main.js purge-legacy-auth --confirm-stopped` using the same Compose project and data volume. Cleanup enables SQLite secure deletion before dropping the old tables. Existing backups, SQLite WAL files from older runs, and filesystem snapshots can still contain previous copies; manage those separately.

Cleanup also verifies that SQLite can finish a truncating WAL checkpoint. If another reader holds an older snapshot, cleanup reports failure even though the old tables may already be removed. Stop those readers and rerun the same command; it is safe to retry.
