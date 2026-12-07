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
# Image records: `prepare` writes the target to .deployed-image.pending; only a successful `start`
# promotes it to .deployed-image and moves the image it replaces to .deployed-image.previous, so a
# deploy that fails before startup never changes the rollback target.
#
# USAGE (from deploy.sh or restore.sh, in DEPLOY_PATH):
#   remote-deploy.sh prepare [latest|rollback]  resolve and pull the target digest, stop the services
#   remote-deploy.sh start                       start the prepared image and record it as deployed
#   remote-deploy.sh stop                        stop the services
#   remote-deploy.sh restart                     start the recorded deployed image (no history change)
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

resolve_latest_digest() {
    # Command substitution does not inherit errexit: without the explicit return a failed pull
    # would go on to inspect a stale cached tag and deploy the old release.
    docker pull "$IMAGE_REPO:$IMAGE_TAG" >/dev/null || return $?
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE_REPO:$IMAGE_TAG" \
        | grep "^${IMAGE_REPO}@sha256:" | head -1
}

case "${1:-}" in
    prepare)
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
        docker pull "$target" >/dev/null
        printf '%s\n' "$target" > .deployed-image.pending
        stop_services "$current"
        ;;
    start)
        target=$(recorded_image .deployed-image.pending)
        if [ -z "$target" ]; then
            echo "❌ No image in .deployed-image.pending; run prepare first." >&2
            exit 1
        fi
        start_services "$target"
        current=$(recorded_image .deployed-image)
        if [ -n "$current" ] && [ "$current" != "$target" ]; then
            printf '%s\n' "$current" > .deployed-image.previous
        fi
        printf '%s\n' "$target" > .deployed-image
        rm -f .deployed-image.pending
        echo ""
        echo "🌐 Admin Interface: http://127.0.0.1:${ADMIN_PORT:-3001} (via Cloudflare Tunnel/Access)"
        echo "🌐 Embed Interface: http://127.0.0.1:${EMBED_PORT:-3002} (via Cloudflare Tunnel)"
        echo "💾 Data is persisted at: $DATA_PATH"
        echo "🧹 Cleaning up dangling Docker images..."
        docker image prune -f >/dev/null
        ;;
    stop)
        stop_services "$(recorded_image .deployed-image)"
        ;;
    restart)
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
        echo "Usage: $0 prepare [latest|rollback] | start | stop | restart | data-path | logs" >&2
        exit 2
        ;;
esac
