# Scale to zero on the Pi

Travel Tracker is rarely used, so in `scale-to-zero` mode nothing of it runs while nobody visits.
systemd keeps the two ports cloudflared connects to and starts the app on the first connection. The
app stops again after a quiet period. The first request after a pause waits about 1.5–3 s for the
container to start. Everything after that is as fast as before.

`always-on` (two permanent containers, as before) stays the default and is the fallback.
`DEPLOY_MODE` in `deploy/.env` switches between the two modes.

## How it works

```
cloudflared ─► 127.0.0.1:ADMIN_PORT  travel-tracker-admin.socket ─► travel-tracker-admin-proxy.service ─┐
             (tt-admin hostname)       (systemd holds the port)     (systemd-socket-proxyd,              │
                                                                     exits after ADMIN_IDLE_TIME)        ├─► 127.0.0.1:BACKEND_PORT
cloudflared ─► 127.0.0.1:EMBED_PORT  travel-tracker-public.socket ─► travel-tracker-public-proxy.service ┘    container "travel-tracker"
             (public hostname)                                      (exits after PUBLIC_IDLE_TIME)            (travel-tracker.service)
```

- **One container serves both hostnames.** The app treats a request as admin or public from its
  Host header (`ADMIN_DOMAIN`). The always-on admin and embed containers have no other separation
  (see Security). One process means one cold start per wake and roughly half the memory.
- **Sockets** (`*.socket`) listen on `127.0.0.1:ADMIN_PORT` and `127.0.0.1:EMBED_PORT` and cost
  nothing at idle: no process runs. A connection starts that port's proxy.
- **Proxies** (`*-proxy.service`) run `systemd-socket-proxyd --exit-idle-time=…`. They have
  `BindsTo=`/`After=` on the container unit, so they forward only once the app is ready. Each proxy
  exits after its idle time without connections: 30 min for admin, 10 min for public.
- **Container unit** (`travel-tracker.service`, `StopWhenUnneeded=yes`) runs `remote-deploy.sh wake`
  (`docker start`) and then `docker wait`. The dormant container is a stopped container, so a
  host-wide `docker container prune` or `docker system prune` deletes it; `wake` then recreates it
  from the digest in `.deployed-image` before starting it. The unit lives as long as the container. Its `ExecStartPost` readiness gate polls
  `/api/health` for up to `READY_TIMEOUT` seconds (90, below cloudflared's 120 s `connectTimeout`).
  When both proxies have exited, systemd stops the unit and `docker stop -t 15` stops the container.
  If the container crashes, `docker wait` returns and the proxies stop with it. The next connection
  starts both again.
- **Failed wakes** (image missing, image broken, readiness timeout) reject the waiting
  connections (`FlushPending=yes`), so cloudflared returns a 502. The socket keeps listening. Without
  this, a queued connection re-triggers the start at once, systemd hits the socket trigger limit
  within a second, and the port stays closed until someone resets the socket (seen in the Pi test).
  After 5 failed starts within 60 s, further wakes fail at once until that minute has passed.
- **Compose** (`docker-compose.prod.yml`, profile `scale-to-zero`): one service, `restart: "no"`,
  so neither Docker nor a reboot starts it outside systemd. It sets no Docker healthcheck (the
  readiness gate replaces it, and a periodic exec kept the process warm), `stop_grace_period: 15s`,
  `DISABLE_MAP_PREFETCH=true` (no warm-up on every wake), `mem_limit` 1536m (`TT_MEM_LIMIT`) and
  `mem_reservation` 256m, and rotated json-file logs. A full-size admin session peaked at about
  1.13 GB RSS in the Mac benchmark; the Pi has not been measured with the real-size trip yet, so the
  limit only bounds a runaway. The service has its own network, `travel-s2z-network`, with an
  explicit subnet (`TT_NETWORK_SUBNET`, default `10.203.93.0/28`) and inter-container traffic off.
  An explicit subnet takes nothing from RS1's default address pools, which are exhausted. It must
  not be Docker's default bridge (see Security).
- **User units.** The units are systemd `--user` units of the deploy user, in
  `~/.config/systemd/user/`. They run without a login session because lingering is on. The user is
  in the `docker` group, so no step needs sudo. `remote-deploy.sh` renders them from
  `deploy/systemd/*.in`. The rendered files say so; edit the templates, not the installed copies.

## Settings (`deploy/.env`)

| Variable | Default | Meaning |
|---|---|---|
| `DEPLOY_MODE` | `always-on` | `scale-to-zero` switches to the socket units |
| `ADMIN_PORT` / `EMBED_PORT` | 3001 / 3002 (production: 3028 / 3029) | ports cloudflared uses, held by the sockets |
| `BACKEND_PORT` | 13028 | loopback port of the container behind the proxies |
| `ADMIN_IDLE_TIME` / `PUBLIC_IDLE_TIME` | `30min` / `10min` | idle time per proxy (systemd time span) |
| `READY_TIMEOUT` | 90 | seconds the wake waits for `/api/health` |
| `TT_MEM_LIMIT` | `1536m` | container memory limit |
| `TT_NETWORK_SUBNET` | `10.203.93.0/28` | subnet of the container's own network; must not overlap another network on the host |
| `UNIT_PREFIX`, `TT_CONTAINER_NAME` | `travel-tracker` | unit and container names (the Pi test used `tt-s2ztest`) |

## Install / switch production to scale-to-zero

1. Once, on the Pi: check that lingering is on with `loginctl show-user "$USER" -p Linger`. It is
   `yes` on RS1. Otherwise run `sudo loginctl enable-linger "$USER"`; this is the only step that
   needs sudo.
2. In the local `deploy/.env`, set `DEPLOY_MODE=scale-to-zero` and keep `ADMIN_PORT=3028` and
   `EMBED_PORT=3029`.
3. Run `./deploy.sh --deploy-only`, or a full `./deploy.sh`. `prepare` stops the always-on
   containers (`compose down` covers both profiles). `start` then:
   - creates the new container with `compose up --no-start`;
   - installs and enables the units and starts the two sockets;
   - wakes the app through `127.0.0.1:EMBED_PORT/api/health`, as cloudflared would.

   Only then does it record the digest in `.deployed-image`. If the wake fails, the deploy fails and
   the lock is released.

Every later deploy works the same way. `prepare` stops the sockets and units, so no request can
start the old container while it is replaced. `start` recreates the container on the new digest and
re-renders the units, so template changes ship with the deploy. Rollback (`./deploy.sh --rollback`),
the deploy lock, `.deployed-image(.previous)` and image retention work as before.
`remote-deploy.sh stop` and `restart`, which `restore.sh` uses, stop or re-arm the sockets as well.

Manual commands on the Pi (in `DEPLOY_PATH`): `bash remote-deploy.sh status`, `install-units`,
`uninstall-units`, plus `systemctl --user status 'travel-tracker*'` and
`journalctl --user -u travel-tracker.service`.

## Verify

```bash
bash remote-deploy.sh status                     # mode, units, container
curl -s -o /dev/null -w '%{http_code} %{time_starttransfer}\n' http://127.0.0.1:3029/api/health
systemctl --user is-active travel-tracker.service travel-tracker-public-proxy.service
# after PUBLIC_IDLE_TIME (and ADMIN_IDLE_TIME, if the admin site was used) without requests:
docker inspect -f '{{.State.Running}}' travel-tracker      # false
systemctl --user is-active travel-tracker-admin.socket travel-tracker-public.socket   # active active
```

Also check the public site, and the admin site through Cloudflare Access.

## Roll back to always-on

Always switch back with the current scripts first. Reverting this change, or deploying a commit
older than it, while in scale-to-zero copies an older `remote-deploy.sh` that knows nothing about
the units: the enabled sockets keep holding 3028/3029 (also after a reboot), the old `compose up -d`
fails with "address already in use" and both sites stay down. So: switch to always-on as below,
check that 3028/3029 answer from the always-on containers, and only then revert or deploy the older
commit. If it already happened, run `systemctl --user disable --now travel-tracker-admin.socket
travel-tracker-public.socket` on the Pi and deploy again.

Set `DEPLOY_MODE=always-on` (or remove the line) and run `./deploy.sh --deploy-only`. `prepare`
stops the units and removes the scale-to-zero container. `start` uninstalls the units, so the sockets
no longer hold 3028/3029 and do not come back at boot, and then starts the two always-on containers.
Always-on needs its project network again (`travel-network`), the same as every always-on deploy
before. If Docker reports `all predefined address pools have been fully subnetted`, another project
has taken the last free pool. Free one first, or switch the always-on services to
`network_mode: bridge`.

Emergency rollback without a deploy, on the Pi in `DEPLOY_PATH`: run `bash remote-deploy.sh
uninstall-units`, set `DEPLOY_MODE=always-on` in the host's `.env`, then run `bash remote-deploy.sh
restart`. The next `deploy.sh` copies the local `.env` again, so change it there too.

## Security: one container for both hostnames

Admin access is decided only by the Host header: `isAdminHost(host)` compares it with
`ADMIN_DOMAIN`. On 8 Dec 2026, both production containers had the same `ADMIN_DOMAIN`, so the
"embed" container on 3029 would also treat a request carrying the admin Host header as admin. The
two-container split therefore gave no isolation, and one container loses no guarantee. What protects
admin in both setups:

- Cloudflare routes by hostname. Only `tt-admin…` requests reach cloudflared's 3028 rule, and they
  pass Cloudflare Access first. The tunnel keeps the original Host (no `httpHostHeader` override), so
  a public visitor cannot reach the app with the admin Host.
- Every port binds to 127.0.0.1 only, so other containers cannot reach the published ports. Local
  processes could already send any Host header to 3028 directly.
- The container sits on its own network (`travel-s2z-network`, ICC off), not on Docker's default
  bridge. On the default bridge any co-tenant container could connect to the container IP on port
  3000 and get admin by sending the admin Host header, without Cloudflare Access.

Possible hardening later (needs app code): accept admin only when Cloudflare Access's
`Cf-Access-Jwt-Assertion` validates, or give the admin socket its own backend port that the app
treats as the only admin entry.

## Pi spare-port test (RS1, 8 Dec 2026)

Setup:

- Image: the production image (`travel-tracker@sha256:516c4d9c…`, the digest in
  `.deployed-image`).
- Data: a synthetic fixture (`tools/perf/fixture.mjs --scale 0.05`, 2.7 MB, big trip 2 MB pretty)
  in a scratch deploy folder. Its own Compose project `tt-s2ztest`, user units `tt-s2ztest-*`.
- Ports: admin 127.0.0.1:3127 and public 127.0.0.1:3128, backend 13128. Idle time 60 s on both
  proxies.
- Method: driven by the real `remote-deploy.sh restart|stop|status|install-units|uninstall-units`.
- Production containers, ports, units and volume were not touched. Everything was removed afterwards
  and the removal checked.
- Memory: the host had about 2.7–3.1 GB available throughout. The test never came near the 400 MB
  abort line.

| Measurement | Result |
|---|---|
| Idle (scaled to zero) | 0 processes: no container, no proxy, no `docker wait`. The two sockets are file descriptors in the user's systemd. Host available memory went back to its earlier level after each stop. |
| Awake overhead outside the app | `systemd-socket-proxyd` about 6.7 MB RSS per active proxy, `docker wait` about 27 MB RSS. Present only while awake. |
| Container memory while awake | 190–205 MB (`memory.current`) after health, embed and maps requests. Peak 274 MB with 10 concurrent cold requests. Small fixture, preloader off. |
| Cold wake, `/api/health` TTFB | 1.36 s and 1.65 s (two runs; warm: 0.009 s) |
| Cold wake, public `/embed/<trip>` TTFB | 2.05 s and 2.05 s (warm: 0.2–0.3 s) |
| 10 concurrent cold requests (embed, maps, health on both sockets) | All 200. Health 1.5–1.7 s, embed and maps 2.6–2.9 s. They waited in the socket backlog until the readiness gate passed. |
| Admin vs public on one container | Admin socket with admin Host: `/api/cost-tracking/list` 200. Public socket with public Host: 403. |
| Scale-down | Container stopped 60.4–60.5 s after the last request (idle 60 s plus `docker stop` under 1 s) in all 3 cycles. Units ended `inactive`, sockets stayed `active`. |
| Repeated cycles | Two runs of 3 wake/sleep cycles, each after a deploy smoke wake. The second run used the fixed units and logged no failures. |
| Crash while awake (`docker kill`) | The unit and proxy stopped, the socket stayed. The next request woke a fresh container: 200 after 1.35 s. |
| Container missing | Each request was reset quickly (cloudflared would answer 502). The socket kept listening; after 5 failures a minute the start limit makes further failures instant. Recovers after `restart`. (Since then `wake` recreates a missing container; not yet re-tested on the Pi.) |
| `remote-deploy.sh stop` / `restart` / `status` | `stop` closed the ports and removed the container; `restart` recreated the container and re-armed the sockets. |

Unit fixes found by the test (already in the templates):

1. `docker wait` exits 143 when systemd stops it, which marked every normal scale-down as `failed`.
   `SuccessExitStatus=143` fixes it.
2. A failed wake put the socket into `trigger-limit-hit` within a second, and it stopped listening
   for good. `FlushPending=yes` fixes it.
3. Creating a new Compose network failed: `all predefined address pools have been fully
   subnetted`. The test then used Docker's default bridge network; review found that lets co-tenant
   containers reach the app directly, so the service now has its own network with an explicit
   subnet (not yet re-tested on the Pi).
4. `docker stop --time` is deprecated in Docker 29; the unit uses `-t`.

Not covered by the test: cloudflared in front (it keeps idle keep-alive connections to the origin
for about 90 s, which only delays the scale-down), and the real 22 MB trip. Its cold `/embed` render
took 5–8 s in the audit before the slim map payload work. A full-size admin session peaked at about
1.13 GB RSS in the Mac benchmark (`results/final-compare.md`); measure `memory.peak` and
`memory.swap.current` on the Pi with a real-size fixture (admin editor with autosaves plus a
concurrent public embed) before tightening `TT_MEM_LIMIT`.
