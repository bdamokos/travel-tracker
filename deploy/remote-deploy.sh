#!/bin/bash
# ==============================================================================
# Travel Tracker: steps that run on the deployment host (copied there by deploy.sh)
# ==============================================================================
#
# One compose file (docker-compose.prod.yml), Docker Compose v2 (`docker compose`), project name
# `travel-tracker`, and an image pinned by digest. The digest that is running is recorded in
# .deployed-image and the one before it in .deployed-image.previous, so a rollback needs no rebuild.
#
# USAGE (from deploy.sh, in DEPLOY_PATH):
#   remote-deploy.sh prepare [latest|rollback]  resolve the image digest, stop the running services
#   remote-deploy.sh start                       start the services on the recorded digest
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
    docker compose -p travel-tracker -f docker-compose.prod.yml "$@"
}

recorded_image() {
    cat "$1" 2>/dev/null || true
}

resolve_latest_digest() {
    docker pull "$IMAGE_REPO:$IMAGE_TAG" >/dev/null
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

        # Stop whatever runs in the project now (the image does not matter for `down`).
        echo "⏹️  Stopping running services..."
        TRAVEL_TRACKER_IMAGE=${current:-$target} compose down

        if [ -n "$current" ] && [ "$current" != "$target" ]; then
            printf '%s\n' "$current" > .deployed-image.previous
        fi
        printf '%s\n' "$target" > .deployed-image
        ;;
    start)
        target=$(recorded_image .deployed-image)
        if [ -z "$target" ]; then
            echo "❌ No image recorded in .deployed-image; run prepare first." >&2
            exit 1
        fi
        echo "▶️  Starting services on $target..."
        TRAVEL_TRACKER_IMAGE=$target compose up -d
        echo "📊 Services status:"
        TRAVEL_TRACKER_IMAGE=$target compose ps
        echo ""
        echo "🌐 Admin Interface: http://127.0.0.1:${ADMIN_PORT:-3001} (via Cloudflare Tunnel/Access)"
        echo "🌐 Embed Interface: http://127.0.0.1:${EMBED_PORT:-3002} (via Cloudflare Tunnel)"
        echo "💾 Data is persisted at: $DATA_PATH"
        echo "🧹 Cleaning up dangling Docker images..."
        docker image prune -f >/dev/null
        ;;
    data-path)
        printf '%s' "$DATA_PATH"
        ;;
    logs)
        TRAVEL_TRACKER_IMAGE=$(recorded_image .deployed-image) compose logs -f
        ;;
    *)
        echo "Usage: $0 prepare [latest|rollback] | start | data-path | logs" >&2
        exit 2
        ;;
esac
