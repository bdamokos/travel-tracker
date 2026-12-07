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

compose() {
    if ! docker compose version >/dev/null 2>&1; then
        echo "❌ Docker Compose v2 ('docker compose') is required on the deployment host." >&2
        exit 1
    fi
    docker compose -f docker-compose.prod.yml "$@"
}

# `down` ignores the image, but the compose file requires TRAVEL_TRACKER_IMAGE to be set.
stop_services() {
    echo "⏹️  Stopping running services..."
    TRAVEL_TRACKER_IMAGE=${1:-unused-by-down} compose down
}

start_services() {
    echo "▶️  Starting services on $1..."
    TRAVEL_TRACKER_IMAGE=$1 compose up -d
    echo "📊 Services status:"
    TRAVEL_TRACKER_IMAGE=$1 compose ps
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

fail() {
    echo "❌ $*" >&2
    exit 1
}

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
    *)
        echo "Usage: $0 prepare latest|rollback RUN | start RUN | release RUN | stop | restart | data-path | logs" >&2
        exit 2
        ;;
esac
