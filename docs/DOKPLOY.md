# Deploy Ingot on Dokploy (zero-downtime updates)

Ingot is one Docker image (the [`Dockerfile`](../Dockerfile) at the repo root) that runs in two roles:

| Dokploy service | What it is | Holds |
|---|---|---|
| **Application** `ingot` | The server: the site, the API and the mining pool. Traefik sends `ingot.one` to it on port 3000. | The database (a volume) and the server's two signing keys |
| **Application** `ingot-keeper` | The keeper, the only process that moves funds. Same image with `ROLE=keeper`. No domain. | The guardian key, the vault key, and the sealed vault and gas wallets (a volume) |

Both are Dokploy **Applications**, not Compose services. Compose stops the old container before it starts the new one, so the site is down for the restart. An Application runs as a Swarm service, and Swarm can start the new version first and stop the old one only after the new one is healthy. The settings below turn that on for the server.

## What happens on a server update

1. **Build.** Dokploy builds the new image while the old version keeps serving. If the build fails, nothing changes.
2. **Standby.** The new container starts. It checks its keys, serves the web app, and waits as a **standby**: only one server may own the database (a lock file next to it). Its health check counts standby as healthy.
3. **Hand-over.** Swarm stops the old container. The old server lets running requests finish (8 seconds at most, usually well under 1), closes the database and lets go of the lock. The standby takes it within a quarter of a second and starts serving. API requests that reach the standby in between wait a moment instead of failing.
4. **Open pages keep working.** Their scripts and the miner worker stay downloadable from the shared static volume, so someone mining through an update keeps mining. Miners re-fetch their challenge by themselves.
5. **Rollback.** If the new version doesn't become healthy within a minute (missing keys, for example), Swarm puts the previous one back.

The lock is released by the operating system when a server exits, even if it crashes, so there is never a stale lock to clean up.

## Set up the server

1. **Application.**
   - In your Dokploy project, choose **Create Service → Application** and name it `ingot`.
   - In **General**, set the provider to GitHub (`haiderlikesrust/ing`, branch `main`). If the repository is not in the list, the Dokploy GitHub App has no access to it: grant it on GitHub, or use the **Git** provider with `https://github.com/haiderlikesrust/ing.git` (the repository is public).
   - Set **Build Type** to **Dockerfile**, **Dockerfile Path** to `Dockerfile` and **Docker Context Path** to `.`.
2. **Environment.**
   - On your own machine, run `npm run dokploy:env`. It writes `secrets/dokploy.server.env` and `secrets/dokploy.keeper.env`, filled in from your keys. Both stay out of git.
   - Paste `secrets/dokploy.server.env` into the application's **Environment** tab. Set `RPC_URL` to a paid RPC.
   - For a first look with sample data, set `DEMO=1` and `DB_PATH=data/demo.db`. Remove both to go live.
   - The keys are runtime variables. Never put them in **Build-time Arguments**.
3. **Volumes.** In **Advanced → Volumes**, add two **Volume Mounts**:

   | Volume name | Mount path | Why |
   |---|---|---|
   | `ingot-data` | `/app/data` | The database and the hand-over lock. Without it every update starts from an empty database. |
   | `ingot-static` | `/app/apps/web/dist/assets` | Scripts and styles of earlier builds, so pages opened before an update keep working. |

4. **Domain.** In **Domains**, add `ingot.one` with path `/`, container port **3000**, and HTTPS with Let's Encrypt. Point the domain's DNS at the server first. For `www.ingot.one`, add it the same way, then add a "www to non-www" redirect under **Advanced → Redirects**.
5. **Zero-downtime settings.** In **Advanced → Cluster Settings**:
   - **Replicas:** leave it at `1`. Only one server can own the database; a second replica would wait in standby.
   - **Swarm Settings → Update Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "rollback", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Swarm Settings → Rollback Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "pause", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Health Check:** the same check that is built into the image. Paste it anyway, so an update never starts without one:
     ```json
     { "Test": ["CMD", "node", "deploy/healthcheck.mjs"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 60000000000, "Retries": 3 }
     ```
   - **Stop Grace Period:** `30000000000` (30 s), so the old server has time to finish its requests and hand over.
   - Durations in these fields are in nanoseconds (5000000000 = 5 s).
   - Newer Dokploy versions show these settings as form fields instead of JSON. Enter the same values: the health check command is three rows (`CMD`, `node`, `deploy/healthcheck.mjs`), Failure Action is **Rollback** (update) and **Pause** (rollback), Order is **Start First** in both.
6. **Deploy.** Click **Deploy** and follow the build log. Then open `https://ingot.one/api/health`. It should show `"ok": true` and `"state": "active"`.
7. **Optional:** turn on **Autodeploy** so every push to `main` deploys the same way. With the **Git** provider, also add the webhook URL from the **Deployments** tab to the repository on GitHub (Settings → Webhooks, push events).

## The live setup

On the Dokploy host the project is `ingot` with two applications:

| Application | Service name (internal host) | Volumes | Updates |
|---|---|---|---|
| `server` | `ingot-server-fgaop0` | `ingot-data`, `ingot-static` | start-first, rollback on failure |
| `keeper` | `ingot-keeper-r1xpyi` | `ingot-keeper` | default (stop-first) |

The keeper reaches the server at `SERVER_URL=http://ingot-server-fgaop0:3000`.

## Set up the keeper

Without the keeper the site works, but new launches stay "pending" and nothing is bought back or paid out.

1. **Create Service → Application**, name it `ingot-keeper`, same repository, branch and Dockerfile as the server. No domain.
2. **Environment.** Paste `secrets/dokploy.keeper.env`. Check `SERVER_URL`: it is the server application's internal host (shown in its **General** tab) on port 3000. Set `RPC_URL` to a paid RPC. Keep `DRY_RUN=1` for now.
3. **Volume.** Add a **Volume Mount**: volume name `ingot-keeper`, mount path `/app/secrets`. It holds the sealed vault wallets and the gas wallet. **Back it up** (Dokploy → Volume Backups). Losing it, or the vault key in the environment, loses the vaults.
4. **Leave the Swarm update settings at their defaults** (stop the old one first). Two keepers must never run at once, or they would both try to spend the same fees.
5. **Deploy.** The log prints the gas wallet's address. Send it a little SOL for transaction fees.
6. **Go live** only after a real launch has gone through a dry run and the log reads right: set `DRY_RUN=0` and redeploy.

The server and the keeper are meant to check each other: a release needs both the server's signature and the keeper's. Running both on one Dokploy host is fine to start with, but someone who takes over that host gets both keys. Moving the keeper to a second server later needs no code change, only `SERVER_URL=https://ingot.one`.

## Check an update yourself

Leave this running while you click **Deploy**. It should print only `200`, with an occasional slower response during the hand-over:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://ingot.one/api/stats; sleep 0.5; done
```

The new container's log shows `[coordinator] standby: waiting for the running server to hand over the database`, then `[coordinator] active`.

## Rules that keep updates seamless

- **Database changes must be additive.** Add tables and columns; don't rename or drop them in the same release as the code that stops using them. After a rollback, the previous version runs against the new schema.
- **One server, one host.** The hand-over lock works between containers that share a local volume on one machine. It does not work on network storage or across several Swarm nodes.
- **Changing settings needs a redeploy.** Settings are read when the server starts, and the redeploy goes through the same hand-over.
- **Never point another app at `ingot-data` or `ingot-static`.**
- **Changing keys.** `config/public-keys.json` in the repository must match the keys in the environment. If you run `npm run keygen` again, commit the new file and paste the new environment blocks in the same deploy.

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime), [Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
