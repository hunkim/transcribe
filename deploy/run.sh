#!/bin/bash
# Health check (cron */2 and @reboot): start the web/API server and the ASR GPU worker if they are not answering.
# Installed copy: ~/transcribe/bin/run.sh (autodeploy calls it to restart the server).
ADDR=127.0.0.1:8630
WORKER_PORT=8623
mkdir -p ~/transcribe/logs
if ! curl -fsS -o /dev/null --max-time 5 "http://$ADDR/health"; then
  # anchored on the live address so the smoke-test binary (transcribe.build) and transcribe.prev are never matched
  pkill -f "^$HOME/transcribe/bin/transcribe -addr $ADDR" ; sleep 1
  # ~/transcribe/.env (mode 600, not in the repo) holds UPSTAGE_API_KEY for the keyless demo; only the server gets it
  cd ~/transcribe && ( [ -f ~/transcribe/.env ] && { set -a; . ~/transcribe/.env; set +a; }
    exec setsid nohup ~/transcribe/bin/transcribe -addr $ADDR -root ~/transcribe >> ~/transcribe/logs/server.log 2>&1 < /dev/null ) &
  echo "$(date -u +%FT%TZ) server started"
fi
# ASR worker (Cohere Transcribe 2, ~5 GB of GPU memory). It runs the copy installed by autodeploy.
if ! curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$WORKER_PORT/health" && ! pgrep -f "[a]sr_worker.py --port $WORKER_PORT" >/dev/null; then
  cd ~/transcribe/bin && HF_HOME=~/voice/hf setsid nohup ~/voice/envs/cohere/bin/python asr_worker.py --port $WORKER_PORT >> ~/transcribe/logs/worker.log 2>&1 < /dev/null &
  echo "$(date -u +%FT%TZ) worker started"
fi
