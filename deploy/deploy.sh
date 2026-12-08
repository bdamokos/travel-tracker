#!/bin/bash

# ==============================================================================
# Travel Tracker Deployment Script with SSH Key Authentication
# ==============================================================================
#
# This script deploys the Travel Tracker application to a remote Raspberry Pi
# using SSH. It expects SSH key authentication and a pinned host key in
# known_hosts. Password automation is intentionally unsupported so deploys do
# not expose SSH passwords to local process listings or spoofed SSH servers.
#
# USAGE:
# ------
# Build, push, and deploy:  ./deploy.sh
# Deploy only:              ./deploy.sh --deploy-only
#                          ./deploy.sh -d
# Follow logs:              ./deploy.sh --follow-logs
#                          ./deploy.sh -f
# Combined:                 ./deploy.sh -d -f
# Roll back to the previous image (no rebuild):
#                          ./deploy.sh --rollback
#
# The host runs docker-compose.prod.yml with Docker Compose v2 (`docker compose`), pinned to an
# image digest; the host-side steps live in remote-deploy.sh. DEPLOY_MODE in .env chooses always-on
# containers (default) or scale-to-zero behind systemd socket units (SCALE-TO-ZERO.md).
#
# ==============================================================================

# Exit on error
set -e

# Change to deploy directory
cd "$(dirname "$0")"

# Load environment variables
if [ -f .env ]; then
    set -a
    source .env
    set +a
fi

# Configuration
PI_HOST=${PI_HOST:-}
PI_USER=${PI_USER:-pi}
DEPLOY_PATH=${DEPLOY_PATH:-/home/${PI_USER}/travel-tracker}
# SSH connection multiplexing - reuse a single authenticated connection
SSH_CONTROL_DIR=$(mktemp -d "${TMPDIR:-/tmp}/travel-tracker-ssh.XXXXXX")
chmod 700 "$SSH_CONTROL_DIR"
SSH_CONTROL_PATH="${SSH_CONTROL_DIR}/control"
SSH_OPTS=(
    -o ControlMaster=auto
    -o ControlPath="$SSH_CONTROL_PATH"
    -o ControlPersist=300
    -o ServerAliveInterval=30
    -o ServerAliveCountMax=5
)

# Run ID for the host-side deploy lock (remote-deploy.sh); released on exit if the run fails
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$-$RANDOM"
REMOTE_LOCK_HELD=false

# Release the host-side deploy lock after a failed run, then clean up the SSH control socket
cleanup_ssh() {
    if [ "$REMOTE_LOCK_HELD" = true ]; then
        echo "🔓 Releasing the deploy lock on the Pi after the failed run..."
        ssh "${SSH_OPTS[@]}" "$PI_USER@$PI_HOST" "bash $DEPLOY_PATH/remote-deploy.sh release $RUN_ID" \
            || echo "⚠️  Could not release $DEPLOY_PATH/.deploy.lock; remove it once no deploy is running."
    fi
    if [ -n "${PI_HOST:-}" ] && [ -S "$SSH_CONTROL_PATH" ]; then
        ssh -O exit -o ControlPath="$SSH_CONTROL_PATH" "$PI_USER@$PI_HOST" 2>/dev/null || true
    fi
    rm -rf "$SSH_CONTROL_DIR"
}
trap cleanup_ssh EXIT

# Default flag values
FOLLOW_LOGS=false
DEPLOY_ONLY=false
ROLLBACK=false

# Parse command line arguments
parse_args() {
    while [[ $# -gt 0 ]]; do
        case $1 in
            -f|--follow-logs)
                FOLLOW_LOGS=true
                shift
                ;;
            -d|--deploy-only)
                DEPLOY_ONLY=true
                shift
                ;;
            -r|--rollback)
                ROLLBACK=true
                DEPLOY_ONLY=true
                shift
                ;;
            -h|--help)
                echo "Usage: $0 [OPTIONS]"
                echo ""
                echo "Options:"
                echo "  -f, --follow-logs    Follow container logs after deployment"
                echo "  -d, --deploy-only    Skip build and push, deploy the registry's latest image"
                echo "  -r, --rollback       Redeploy the previously deployed image digest (no build)"
                echo "  -h, --help          Show this help message"
                echo ""
                echo "Examples:"
                echo "  $0                  Build, push, and deploy"
                echo "  $0 -f               Build, push, deploy, and follow logs"
                echo "  $0 -d               Deploy only (skip build and push)"
                echo "  $0 -d -f            Deploy only and follow logs"
                echo ""
                echo "Configuration:"
                echo "  Set PI_HOST, PI_USER, and DEPLOY_PATH in .env file"
                echo "  Set REGISTRY_HOST, IMAGE_NAME, IMAGE_TAG for build/push"
                exit 0
                ;;
            *)
                echo "Unknown option: $1"
                echo "Use -h or --help for usage information"
                exit 1
                ;;
        esac
    done
}

# Function to test SSH connection
test_ssh_connection() {
    echo "🔑 Testing SSH connection..."

    if ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=10 "$PI_USER@$PI_HOST" "echo 'SSH connection successful'" >/dev/null 2>&1; then
        echo "✅ SSH connection test successful."
        return 0
    else
        echo "❌ SSH connection failed."
        echo "Please configure SSH key authentication and verify the host key first:"
        echo "  ssh-keyscan -H \"$PI_HOST\""
        echo "  # Verify the fingerprint through a trusted channel before adding it to ~/.ssh/known_hosts"
        echo "  ssh-copy-id \"$PI_USER@$PI_HOST\""
        return 1
    fi
}

# Function to run SSH commands
run_ssh() {
    ssh "${SSH_OPTS[@]}" "$PI_USER@$PI_HOST" "$1"
}

# Function to run SCP
run_scp() {
    scp "${SSH_OPTS[@]}" "$@"
}

# Function to follow logs
follow_logs() {
    echo "📋 Attaching to container logs..."
    echo "💡 Press Ctrl+C to exit log following"
    echo ""
    
    # Use -t flag for interactive terminal to properly handle Ctrl+C
    ssh "${SSH_OPTS[@]}" -t "$PI_USER@$PI_HOST" "bash $DEPLOY_PATH/remote-deploy.sh logs"
}

# Validate configuration
validate_config() {
    if [ -z "$PI_HOST" ]; then
        echo "❌ Error: PI_HOST not set in .env file"
        echo "Please set PI_HOST=your.pi.ip.address in .env"
        echo ""
        echo "Example .env file:"
        echo "PI_HOST=192.168.1.100"
        echo "PI_USER=pi"
        echo "DEPLOY_PATH=/home/pi/travel-tracker"
        exit 1
    fi
    
    echo "📋 Deployment Configuration:"
    echo "   Host: $PI_HOST"
    echo "   User: $PI_USER"
    echo "   Path: $DEPLOY_PATH"
    echo ""
}

# Parse command line arguments
parse_args "$@"

echo "🚀 Starting Travel Tracker deployment process..."

# Validate configuration
validate_config

# Verify SSH key authentication and host key validation before doing any work
test_ssh_connection

# Build and push Docker image unless deploy-only flag is set
if [ "$DEPLOY_ONLY" = false ]; then
    echo "🔨 Building and pushing Docker image..."
    
    # Check if build script exists
    if [ ! -f "build-and-push.sh" ]; then
        echo "❌ Error: build-and-push.sh not found in deploy directory"
        exit 1
    fi
    
    # Run build and push script
    if ! ./build-and-push.sh; then
        echo "❌ Build and push failed. Aborting deployment."
        exit 1
    fi
    
    
    echo "✅ Build and push completed successfully!"
else
    echo "⏩ Skipping build and push (deploy-only mode)"
fi

echo "📋 Deploying Travel Tracker to $PI_USER@$PI_HOST..."

# Copy deployment files to Pi
echo "📦 Copying deployment files to Pi..."
run_ssh "mkdir -p $DEPLOY_PATH/systemd"
run_scp docker-compose.prod.yml remote-deploy.sh .env "$PI_USER@$PI_HOST:$DEPLOY_PATH/"
# Scale-to-zero unit templates (used when DEPLOY_MODE=scale-to-zero; see SCALE-TO-ZERO.md)
run_scp systemd/app.service.in systemd/listener.socket.in systemd/proxy.service.in systemd/wait-ready.sh \
    "$PI_USER@$PI_HOST:$DEPLOY_PATH/systemd/"

# Resolve the image digest and stop the running services on the Pi
echo "🔄 Running deployment on Pi..."
if [ "$ROLLBACK" = true ]; then
    PREPARE_MODE=rollback
else
    PREPARE_MODE=latest
fi
# prepare releases its own lock when it fails, so mark it held only after it succeeds
run_ssh "bash $DEPLOY_PATH/remote-deploy.sh prepare $PREPARE_MODE $RUN_ID"
REMOTE_LOCK_HELD=true

# Create local backup of remote data directory
echo "💾 Creating local backup of remote data directory..."
LOCAL_BACKUP_DIR=${LOCAL_BACKUP_DIR:-"${XDG_STATE_HOME:-$HOME/.local/state}/travel-tracker/backups"}
mkdir -p "$LOCAL_BACKUP_DIR"
chmod 700 "$LOCAL_BACKUP_DIR"
BACKUP_TIMESTAMP=$(date +"%Y%m%d-%H%M%S")
LOCAL_BACKUP_FILE="$LOCAL_BACKUP_DIR/data-$BACKUP_TIMESTAMP.tar.gz"

# Resolve remote data path
REMOTE_DATA_PATH=$(run_ssh "bash $DEPLOY_PATH/remote-deploy.sh data-path")
REMOTE_DATA_PATH=$(echo "$REMOTE_DATA_PATH" | tr -d '\r')
if [ -z "$REMOTE_DATA_PATH" ]; then
    echo "❌ Failed to resolve remote data path."
    exit 1
fi

REMOTE_DATA_PATH_ESCAPED=$(printf '%q' "$REMOTE_DATA_PATH")
if (umask 077 && ssh "${SSH_OPTS[@]}" "$PI_USER@$PI_HOST" "tar -czf - -C $REMOTE_DATA_PATH_ESCAPED ." > "$LOCAL_BACKUP_FILE"); then
    chmod 600 "$LOCAL_BACKUP_FILE"
    echo "✅ Local backup saved to $LOCAL_BACKUP_FILE"
else
    echo "❌ Failed to download remote backup."
    rm -f "$LOCAL_BACKUP_FILE"
    exit 1
fi

# Apply retention policy locally: keep backups from last 7 days and at least the 10 most recent
if command -v gdate &> /dev/null; then
    LIMIT_TIMESTAMP=$(gdate -d '7 days ago' +%s)
elif date -d '7 days ago' +%s >/dev/null 2>&1; then
    LIMIT_TIMESTAMP=$(date -d '7 days ago' +%s)
else
    LIMIT_TIMESTAMP=$(date -v-7d +%s)
fi

if ls "$LOCAL_BACKUP_DIR"/data-*.tar.gz >/dev/null 2>&1; then
    IFS=$'\n' BACKUP_FILES=($(ls -1t "$LOCAL_BACKUP_DIR"/data-*.tar.gz 2>/dev/null))
    unset IFS
    KEEP_COUNT=0
    for BACKUP_FILE in "${BACKUP_FILES[@]}"; do
        [ -f "$BACKUP_FILE" ] || continue
        if stat -f "%m" "$BACKUP_FILE" >/dev/null 2>&1; then
            FILE_TIMESTAMP=$(stat -f "%m" "$BACKUP_FILE")
        else
            FILE_TIMESTAMP=$(stat -c "%Y" "$BACKUP_FILE")
        fi
        KEEP=0
        if [ "$KEEP_COUNT" -lt 10 ]; then
            KEEP=1
        fi
        if [ "$FILE_TIMESTAMP" -ge "$LIMIT_TIMESTAMP" ]; then
            KEEP=1
        fi
        if [ "$KEEP" -eq 0 ]; then
            echo "🗑️  Removing expired backup $BACKUP_FILE"
            rm -f "$BACKUP_FILE"
        fi
        KEEP_COUNT=$((KEEP_COUNT + 1))
    done
fi

echo "📂 Current local backups in $LOCAL_BACKUP_DIR:"
if ! ls -1t "$LOCAL_BACKUP_DIR"; then
    echo "ℹ️  No backups found in $LOCAL_BACKUP_DIR"
fi

# Restart services after local backup
if run_ssh "bash $DEPLOY_PATH/remote-deploy.sh start $RUN_ID"; then
    REMOTE_LOCK_HELD=false
else
    echo "❌ Starting the services failed."
    exit 1
fi

echo ""
echo "✅ Deployment completed successfully!"
if [ "${DEPLOY_MODE:-always-on}" = scale-to-zero ]; then
    echo "🖥️  Deployed to $PI_HOST in scale-to-zero mode: the app starts on the first request."
else
    echo "🖥️  Services are now running on your Pi at $PI_HOST"
fi

# Follow logs if requested
if [ "$FOLLOW_LOGS" = true ]; then
    echo ""
    follow_logs
else
    echo "💡 To follow logs, run: $0 --follow-logs"
fi
