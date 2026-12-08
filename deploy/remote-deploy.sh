#!/bin/bash
# ==============================================================================
# Travel Tracker: steps that run on the deployment host (copied there by deploy.sh)
# ==============================================================================
#
# One compose file (docker-compose.prod.yml), Docker Compose v2 (`docker compose`) and an image
# pinned by digest. The project name is Compose's default (the DEPLOY_PATH folder name, or
# COMPOSE_PROJECT_NAME from .env), as before: the data volume is named after the project, so
# forcing a name would start existing installs on an empty volume.
#
# One deploy at a time: `prepare` takes the lock directory .deploy.lock (atomic mkdir) for its run ID
# and keeps the target digest inside it; `start` with the same run ID starts that image, and only
# then promotes it to .deployed-image and moves the image it replaces to .deployed-image.previous.
# A deploy that fails before startup never changes the rollback target, and an overlapping deploy or
# rollback cannot start another run's image. deploy.sh releases the lock if its run fails.
#
# USAGE (from deploy.sh or restore.sh, in DEPLOY_PATH):
#   remote-deploy.sh prepare latest|rollback RUN  lock, resolve and pull the target digest, stop the services
#   remote-deploy.sh start RUN                     start the prepared image, record it, release the lock
#   remote-deploy.sh release RUN                   release the lock after a failed run
#   remote-deploy.sh stop                          stop the services (refused during a deploy)
#   remote-deploy.sh restart                       start the recorded deployed image (no history change)
#   remote-deploy.sh data-path                   print the resolved data directory
#   remote-deploy.sh logs                        follow service logs
#   remote-deploy.sh status                      show the mode, units and containers
#   remote-deploy.sh install-units               (re)install the scale-to-zero systemd user units
#   remote-deploy.sh uninstall-units             stop, disable and remove them
#   remote-deploy.sh wake                        (the container unit) start the container, recreating it if missing
#
# DEPLOY_MODE in .env picks the lifecycle (see SCALE-TO-ZERO.md):
#   always-on (default)  the admin and embed containers run permanently on ADMIN_PORT/EMBED_PORT
#   scale-to-zero        systemd user sockets hold ADMIN_PORT/EMBED_PORT and start one container
#                        (BACKEND_PORT) on the first connection; it stops again after the idle time
# The units are systemd --user units of the deploy user (lingering on), so no step needs sudo.
# ==============================================================================

set -eo pipefail

cd "$(dirname "$0")"

set -a
# shellcheck disable=SC1091
source .env
set +a

DATA_PATH=${DATA_PATH:-~/travel-tracker/data}
DATA_PATH=$(eval echo "$DATA_PATH")
export DATA_PATH
IMAGE_REGISTRY=${REGISTRY_PULL_HOST:-$REGISTRY_HOST}
export IMAGE_REGISTRY
IMAGE_REPO="${IMAGE_REGISTRY}:5010/${IMAGE_NAME:-travel-tracker}"
IMAGE_TAG=${IMAGE_TAG:-latest}

DEPLOY_MODE=${DEPLOY_MODE:-always-on}
case "$DEPLOY_MODE" in
    always-on|scale-to-zero) ;;
    *) echo "❌ DEPLOY_MODE must be always-on or scale-to-zero (got '$DEPLOY_MODE')." >&2; exit 1 ;;
esac

compose_with() {
    if ! docker compose version >/dev/null 2>&1; then
        echo "❌ Docker Compose v2 ('docker compose') is required on the deployment host." >&2
        exit 1
    fi
    docker compose -f docker-compose.prod.yml "$@"
}

# Services of the current DEPLOY_MODE (each mode is a Compose profile).
compose() {
    compose_with --profile "$DEPLOY_MODE" "$@"
}

fail() {
    echo "❌ $*" >&2
    exit 1
}

# --- scale-to-zero: systemd user units ----------------------------------------------------------
# SSH sessions get XDG_RUNTIME_DIR from pam_systemd; set it for other non-login shells too.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
UNIT_PREFIX=${UNIT_PREFIX:-travel-tracker}
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
TT_CONTAINER_NAME=${TT_CONTAINER_NAME:-travel-tracker}
BACKEND_PORT=${BACKEND_PORT:-13028}
READY_TIMEOUT=${READY_TIMEOUT:-90}
export TT_CONTAINER_NAME BACKEND_PORT
UNITS="$UNIT_PREFIX.service $UNIT_PREFIX-admin.socket $UNIT_PREFIX-admin-proxy.service $UNIT_PREFIX-public.socket $UNIT_PREFIX-public-proxy.service"
SOCKETS="$UNIT_PREFIX-admin.socket $UNIT_PREFIX-public.socket"

units_installed() {
    [ -f "$UNIT_DIR/$UNIT_PREFIX.service" ]
}

socket_proxyd_path() {
    local candidate
    for candidate in /lib/systemd/systemd-socket-proxyd /usr/lib/systemd/systemd-socket-proxyd; do
        if [ -x "$candidate" ]; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}

# render_unit TEMPLATE TARGET [ROLE LISTEN IDLE]
render_unit() {
    sed -e "s|@PREFIX@|$UNIT_PREFIX|g" \
        -e "s|@CONTAINER@|$TT_CONTAINER_NAME|g" \
        -e "s|@BACKEND_PORT@|$BACKEND_PORT|g" \
        -e "s|@DEPLOY_PATH@|$PWD|g" \
        -e "s|@DOCKER@|$DOCKER_BIN|g" \
        -e "s|@DOCKER_DIR@|$(dirname "$DOCKER_BIN")|g" \
        -e "s|@SOCKET_PROXYD@|$SOCKET_PROXYD|g" \
        -e "s|@READY_TIMEOUT@|$READY_TIMEOUT|g" \
        -e "s|@START_TIMEOUT@|$((READY_TIMEOUT + 30))|g" \
        -e "s|@ROLE@|${3:-}|g" \
        -e "s|@LISTEN@|${4:-}|g" \
        -e "s|@IDLE@|${5:-}|g" \
        "systemd/$1" > "$2.tmp"
    mv "$2.tmp" "$2"
}

# Everything install_units needs; prepare checks it before stopping anything.
units_preflight() {
    [ -f systemd/app.service.in ] || fail "The systemd/ templates are missing in $PWD; deploy.sh copies them."
    if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
        fail "User units need lingering to run without a login session. Run once: sudo loginctl enable-linger $(id -un)"
    fi
    case "$READY_TIMEOUT" in ''|*[!0-9]*) fail "READY_TIMEOUT must be a number of seconds." ;; esac
    DOCKER_BIN=$(command -v docker) || fail "docker is not on PATH."
    SOCKET_PROXYD=$(socket_proxyd_path) || fail "systemd-socket-proxyd was not found (systemd 246+ ships it)."
    command -v curl >/dev/null || fail "curl is required for the readiness gate."
}

install_units() {
    units_preflight
    mkdir -p "$UNIT_DIR"
    echo "🧩 Installing the $UNIT_PREFIX units in $UNIT_DIR..."
    render_unit app.service.in "$UNIT_DIR/$UNIT_PREFIX.service"
    render_unit listener.socket.in "$UNIT_DIR/$UNIT_PREFIX-admin.socket" admin "127.0.0.1:${ADMIN_PORT:-3001}"
    render_unit proxy.service.in "$UNIT_DIR/$UNIT_PREFIX-admin-proxy.service" admin "" "${ADMIN_IDLE_TIME:-30min}"
    render_unit listener.socket.in "$UNIT_DIR/$UNIT_PREFIX-public.socket" public "127.0.0.1:${EMBED_PORT:-3002}"
    render_unit proxy.service.in "$UNIT_DIR/$UNIT_PREFIX-public-proxy.service" public "" "${PUBLIC_IDLE_TIME:-10min}"
    systemctl --user daemon-reload
    # shellcheck disable=SC2086
    systemctl --user enable $SOCKETS >/dev/null 2>&1
}

stop_units() {
    units_installed || return 0
    echo "⏹️  Stopping the $UNIT_PREFIX sockets and container unit..."
    # shellcheck disable=SC2086
    systemctl --user stop $UNITS
}

uninstall_units() {
    units_installed || { echo "No $UNIT_PREFIX units in $UNIT_DIR."; return 0; }
    stop_units
    # shellcheck disable=SC2086
    systemctl --user disable $SOCKETS >/dev/null 2>&1 || true
    for unit in $UNITS; do rm -f "$UNIT_DIR/$unit"; done
    systemctl --user daemon-reload
    # shellcheck disable=SC2086
    systemctl --user reset-failed $UNITS >/dev/null 2>&1 || true
    echo "🧹 Removed the $UNIT_PREFIX units."
}

start_units() {
    install_units
    # shellcheck disable=SC2086
    systemctl --user reset-failed $UNITS >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    systemctl --user start $SOCKETS
    # Wake the app through the public socket, as cloudflared would.
    local url="http://127.0.0.1:${EMBED_PORT:-3002}/api/health"
    echo "🩺 Waking the app through $url..."
    if ! curl -fsS -o /dev/null --max-time $((READY_TIMEOUT + 30)) "$url"; then
        # shellcheck disable=SC2086
        systemctl --user --no-pager status $UNITS || true
        fail "The app did not answer through the socket units."
    fi
    echo "✅ Answered; it stops again after ${PUBLIC_IDLE_TIME:-10min} without connections."
}

# `down` ignores the image, but the compose file requires TRAVEL_TRACKER_IMAGE to be set. Stops the
# units and the services of both modes, so switching DEPLOY_MODE never leaves the other one running.
stop_services() {
    echo "⏹️  Stopping running services..."
    stop_units
    TRAVEL_TRACKER_IMAGE=${1:-unused-by-down} compose_with --profile always-on --profile scale-to-zero down
}

start_services() {
    if [ "$DEPLOY_MODE" = scale-to-zero ]; then
        echo "▶️  Creating the container on $1 (systemd starts it on demand)..."
        TRAVEL_TRACKER_IMAGE=$1 compose up --no-start
        start_units
    else
        # Sockets left from scale-to-zero would hold the ports, and come back at boot.
        if units_installed; then uninstall_units; fi
        echo "▶️  Starting services on $1..."
        TRAVEL_TRACKER_IMAGE=$1 compose up -d
    fi
    echo "📊 Services status:"
    TRAVEL_TRACKER_IMAGE=$1 compose ps -a
}

recorded_image() {
    cat "$1" 2>/dev/null || true
}

# Retention on a shared host: remove only this project's images (IMAGE_REPO), by exact ID, keeping
# the deployed and the rollback image. Never `docker image prune`: it deletes other projects'
# untagged rollback images too.
remove_superseded_images() {
    local keep="" ref id
    for ref in "$@"; do
        [ -n "$ref" ] || continue
        id=$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null) || continue
        keep="$keep $id"
    done
    docker image ls --no-trunc --format '{{.ID}}' "$IMAGE_REPO" | sort -u | while read -r id; do
        case " $keep " in
            *" $id "*) ;;
            *)
                echo "   removing $id"
                # Images still used by a container, or carrying another repository's tag, stay.
                docker image rm "$id" >/dev/null 2>&1 || echo "   kept $id (in use or tagged elsewhere)"
                ;;
        esac
    done
}

LOCK_DIR=.deploy.lock

lock_owner() {
    recorded_image "$LOCK_DIR/run"
}

acquire_lock() {
    [ -n "$1" ] || fail "A run ID is required (deploy.sh passes one)."
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        fail "Another deploy (run $(lock_owner), since $(recorded_image "$LOCK_DIR/since")) holds $PWD/$LOCK_DIR. If none is running, remove that directory and retry."
    fi
    printf '%s\n' "$1" > "$LOCK_DIR/run"
    date '+%Y-%m-%d %H:%M:%S %Z' > "$LOCK_DIR/since"
}

require_lock() {
    [ -n "$1" ] && [ "$(lock_owner)" = "$1" ] || fail "Run $1 does not hold $PWD/$LOCK_DIR; another deploy may have taken over. Nothing was started."
}

refuse_during_deploy() {
    [ ! -d "$LOCK_DIR" ] || fail "A deploy (run $(lock_owner)) is in progress ($PWD/$LOCK_DIR); retry after it finishes."
}

resolve_latest_digest() {
    # Command substitution does not inherit errexit: without the explicit return a failed pull
    # would go on to inspect a stale cached tag and deploy the old release.
    docker pull "$IMAGE_REPO:$IMAGE_TAG" >/dev/null || return $?
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE_REPO:$IMAGE_TAG" \
        | grep "^${IMAGE_REPO}@sha256:" | head -1
}

case "${1:-}" in
    prepare)
        acquire_lock "${3:-}"
        # Release the lock if preparation fails; deploy.sh releases it for later failures.
        trap '[ $? -eq 0 ] || rm -rf "$LOCK_DIR"' EXIT
        if [ "$DEPLOY_MODE" = scale-to-zero ]; then units_preflight; fi
        mkdir -p "$DATA_PATH"
        current=$(recorded_image .deployed-image)
        previous=$(recorded_image .deployed-image.previous)
        if [ "${2:-latest}" = "rollback" ]; then
            if [ -z "$previous" ]; then
                echo "❌ No previous image recorded in .deployed-image.previous; nothing to roll back to." >&2
                exit 1
            fi
            target=$previous
        else
            echo "⬇️  Pulling $IMAGE_REPO:$IMAGE_TAG..."
            target=$(resolve_latest_digest)
        fi
        if [ -z "$target" ]; then
            echo "❌ Could not resolve a digest for $IMAGE_REPO:$IMAGE_TAG." >&2
            exit 1
        fi
        echo "📌 Target image: $target"
        # A rollback target is usually still on the host; pull only when it is not.
        docker image inspect "$target" >/dev/null 2>&1 || docker pull "$target" >/dev/null
        printf '%s\n' "$target" > "$LOCK_DIR/image"
        stop_services "$current"
        ;;
    start)
        require_lock "${2:-}"
        target=$(recorded_image "$LOCK_DIR/image")
        [ -n "$target" ] || fail "No prepared image in $LOCK_DIR; run prepare first."
        start_services "$target"
        current=$(recorded_image .deployed-image)
        if [ -n "$current" ] && [ "$current" != "$target" ]; then
            printf '%s\n' "$current" > .deployed-image.previous
        fi
        printf '%s\n' "$target" > .deployed-image
        # Clean up while still holding the lock, so a following deploy cannot pull an image that this
        # cleanup would then remove. Cleanup is best-effort: the services are already running.
        echo "🧹 Removing superseded $IMAGE_REPO images (keeping the deployed and rollback images)..."
        remove_superseded_images "$target" "$(recorded_image .deployed-image.previous)" \
            || echo "⚠️  Image cleanup did not finish; the deployment itself succeeded."
        rm -rf "$LOCK_DIR"
        echo ""
        echo "🌐 Admin Interface: http://127.0.0.1:${ADMIN_PORT:-3001} (via Cloudflare Tunnel/Access)"
        echo "🌐 Embed Interface: http://127.0.0.1:${EMBED_PORT:-3002} (via Cloudflare Tunnel)"
        echo "⚙️  Mode: $DEPLOY_MODE"
        echo "💾 Data is persisted at: $DATA_PATH"
        ;;
    release)
        if [ -n "${2:-}" ] && [ "$(lock_owner)" = "$2" ]; then
            rm -rf "$LOCK_DIR"
        fi
        ;;
    stop)
        refuse_during_deploy
        stop_services "$(recorded_image .deployed-image)"
        ;;
    restart)
        refuse_during_deploy
        target=$(recorded_image .deployed-image)
        if [ -z "$target" ]; then
            echo "❌ No image recorded in .deployed-image; deploy with deploy.sh first." >&2
            exit 1
        fi
        start_services "$target"
        ;;
    data-path)
        printf '%s' "$DATA_PATH"
        ;;
    logs)
        TRAVEL_TRACKER_IMAGE=$(recorded_image .deployed-image) compose logs -f
        ;;
    status)
        echo "⚙️  Mode: $DEPLOY_MODE"
        if units_installed; then
            # shellcheck disable=SC2086
            systemctl --user --no-pager list-units --all $UNITS
        fi
        TRAVEL_TRACKER_IMAGE=$(recorded_image .deployed-image) \
            compose_with --profile always-on --profile scale-to-zero ps -a
        ;;
    install-units)
        refuse_during_deploy
        install_units
        echo "Installed and enabled. 'restart' or the next deploy starts the sockets (DEPLOY_MODE=scale-to-zero)."
        ;;
    uninstall-units)
        refuse_during_deploy
        uninstall_units
        ;;
    wake)
        # ExecStartPre of the container unit. The dormant container is a stopped container, which
        # `docker container prune` / `docker system prune` delete; recreate it from the recorded
        # digest instead of failing every wake until someone redeploys.
        if docker container inspect "$TT_CONTAINER_NAME" >/dev/null 2>&1; then
            exec docker start "$TT_CONTAINER_NAME"
        fi
        [ "$DEPLOY_MODE" = scale-to-zero ] || fail "DEPLOY_MODE is $DEPLOY_MODE; the scale-to-zero container is not deployed."
        refuse_during_deploy
        target=$(recorded_image .deployed-image)
        [ -n "$target" ] || fail "Container $TT_CONTAINER_NAME is missing and no image is recorded in .deployed-image."
        echo "⚠️  Container $TT_CONTAINER_NAME is missing (pruned?); recreating it on $target..." >&2
        TRAVEL_TRACKER_IMAGE=$target compose up --no-start
        exec docker start "$TT_CONTAINER_NAME"
        ;;
    *)
        echo "Usage: $0 prepare latest|rollback RUN | start RUN | release RUN | stop | restart | data-path | logs | status | install-units | uninstall-units | wake" >&2
        exit 2
        ;;
esac
