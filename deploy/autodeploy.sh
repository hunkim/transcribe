#!/bin/bash
# Pull-based auto-deploy for transcribe.toy.x.upstage.ai. Runs from cron every 2 minutes on the GPU host;
# nothing listens publicly and the repo is read through a read-only deploy key.
#
#  1. Cheap check: compare origin/main (git ls-remote) with the deployed commit.
#  2. web/ changed: build the Rust server (cargo --release), smoke-test it on a spare loopback port, then swap
#     it in and restart. A failed build or smoke test leaves the running server alone.
#  3. worker/ changed: install the new asr_worker.py and restart the worker (the model reloads in ~20 s; during
#     that time the API answers 503).
#
# Install a copy outside the repo (so a pull never rewrites the running script):
#   install -m 700 deploy/autodeploy.sh deploy/run.sh ~/transcribe/bin/
#   crontab:  */2 * * * * $HOME/transcribe/bin/autodeploy.sh >> $HOME/transcribe/logs/deploy.log 2>&1
#             */2 * * * * $HOME/transcribe/bin/run.sh >> $HOME/transcribe/logs/cron.log 2>&1
# The repo remote uses an SSH alias (github-transcribe) bound to a read-only deploy key.
set -uo pipefail

ROOT="$HOME/transcribe"
REPO="$ROOT/repo"
BIN="$ROOT/bin"
ADDR="127.0.0.1:8630"
TEST_ADDR="127.0.0.1:8639"
WORKER_PORT=8623
# Rust toolchain from rustup (~/.cargo); C deps and linking use the system gcc (/usr/bin/cc).
export PATH="$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin"
export CARGO_TARGET_DIR="$ROOT/.cache/cargo-target"
# A hung SSH to GitHub must not hold the lock forever (later runs would silently exit at flock).
export GIT_SSH_COMMAND="ssh -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3"

mkdir -p "$ROOT/logs"
exec 9>"$ROOT/.autodeploy.lock"
flock -n 9 || exit 0  # another run in progress

log() { echo "$(date -u +%FT%TZ) $*"; }
up() { curl -fsS -o /dev/null --max-time 5 "http://$1/health" && curl -fsS -o /dev/null --max-time 5 "http://$1/"; }
changed() { [ -z "$2" ] || ! git -C "$REPO" cat-file -e "$2" 2>/dev/null || ! git -C "$REPO" diff --quiet "$2" "$3" -- "$1"; }

restart_server() {
  for p in $(pgrep -f "^$BIN/[t]ranscribe -addr $ADDR"); do kill "$p"; done
  sleep 1
  # 9>&-: children must not inherit the lock fd, or the long-running server holds it and blocks every later run
  "$BIN/run.sh" > /dev/null 2>&1 < /dev/null 9>&-
  for _ in $(seq 1 20); do up "$ADDR" && return 0; sleep 0.5; done
  return 1
}

deploy_web() {
  local want="$1" tmp="$BIN/transcribe.build"
  if ! (cd "$REPO/web" && timeout 1200 cargo build --release --locked -q && cp "$CARGO_TARGET_DIR/release/transcribe" "$tmp") >> "$ROOT/logs/deploy-build.log" 2>&1; then
    log "BUILD FAILED at ${want:0:7} (see deploy-build.log); keeping current server"; rm -f "$tmp"; return 1
  fi
  "$tmp" -addr "$TEST_ADDR" -root "$ROOT" >> "$ROOT/logs/deploy-build.log" 2>&1 9>&- &  # smoke test on a spare port
  local pid=$! ok=1
  for _ in $(seq 1 20); do
    if up "$TEST_ADDR"; then ok=0; break; fi
    sleep 0.5
  done
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  if [ $ok -ne 0 ]; then log "SMOKE TEST FAILED at ${want:0:7}; keeping current server"; rm -f "$tmp"; return 1; fi
  chmod 700 "$tmp"
  cp -p "$BIN/transcribe" "$BIN/transcribe.prev" 2>/dev/null
  mv -f "$tmp" "$BIN/transcribe"
  if restart_server; then return 0; fi
  log "new binary failed to start at ${want:0:7}; rolling back"
  [ -f "$BIN/transcribe.prev" ] && mv -f "$BIN/transcribe.prev" "$BIN/transcribe"
  restart_server || log "ROLLBACK FAILED: server down"
  return 1
}

deploy_worker() {
  python3 -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$REPO/worker/asr_worker.py" || { log "worker has a syntax error; keeping current worker"; return 1; }
  install -m 600 "$REPO/worker/asr_worker.py" "$BIN/asr_worker.py"
  for p in $(pgrep -f "[a]sr_worker.py --port $WORKER_PORT"); do kill "$p"; done
  sleep 1
  "$BIN/run.sh" > /dev/null 2>&1 < /dev/null 9>&-
}

deploy() {
  local want="$1" have="$2" what=""
  timeout 120 git -C "$REPO" fetch -q origin main || { log "fetch failed"; return 1; }
  git -C "$REPO" reset -q --hard "$want" || { log "reset to ${want:0:7} failed"; return 1; }
  if changed web/ "$have" "$want" || [ ! -x "$BIN/transcribe" ]; then
    deploy_web "$want" || { echo "$want" > "$ROOT/.failed"; return 1; }
    what="web"
  fi
  if changed worker/ "$have" "$want" || [ ! -f "$BIN/asr_worker.py" ]; then
    deploy_worker || { echo "$want" > "$ROOT/.failed"; return 1; }
    what="$what worker"
  fi
  echo "$want" > "$ROOT/.deployed"
  log "deployed ${want:0:7} (${what:-nothing to rebuild}): $(git -C "$REPO" log -1 --format=%s)"
}

want=$(timeout 60 git -C "$REPO" ls-remote -q origin refs/heads/main 2>/dev/null | cut -f1)
have=$(cat "$ROOT/.deployed" 2>/dev/null || true)
failed=$(cat "$ROOT/.failed" 2>/dev/null || true)
if [ -n "$want" ] && [ "$want" != "$have" ] && [ "$want" != "$failed" ]; then  # a failed commit waits for the next push
  deploy "$want" "$have"
fi
