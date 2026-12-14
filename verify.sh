#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
source ./fixtures.sh
export COMPOSE_PROJECT_NAME="modelgate-proof-$$-${RANDOM}"
unset COMPOSE_FILE COMPOSE_PROFILES
mkdir -p reports/local
output="reports/local"
compose(){ docker compose --env-file /dev/null -f compose.yaml -p "$COMPOSE_PROJECT_NAME" "$@"; }
cleanup(){
  rc=$?
  if [ "$rc" != 0 ]; then compose logs --tail 50 gateway rag-service dashboard; fi
  compose --profile proof down -v --remove-orphans
  exit "$rc"
}
trap cleanup EXIT
compose up -d --build --wait --wait-timeout 210
compose ps
compose ps --format json > "$output/health.jsonl"
python3 - <<'PY'
import json,pathlib
rows=[json.loads(line) for line in pathlib.Path('reports/local/health.jsonl').read_text().splitlines() if line]
assert {r['Service'] for r in rows if r['Health']=='healthy'}=={'gateway','dashboard','postgres','redis','rag-service','grafana','prometheus'}
PY
compose exec -T rag-service python evals/isolation.py --url http://127.0.0.1:8000
evaluate(){
  compose exec -T -e MOCK_LLM=true -e EVAL_API_KEY="$EVAL_API_KEY" -e EVAL_TENANT_ID=eval-local rag-service \
    python evals/run.py --url http://127.0.0.1:8000 --gateway-url http://gateway:8080 "$@"
}
evaluate --output /reports
evaluate --challenge --output /reports/challenge
compose cp rag-service:/reports/. "$output/"
python3 evals/audit.py "$output/scorecard.json" "$output/challenge/scorecard.json"
node --test tests/integration.mjs | tee "$output/integration.txt"
node tests/ui.mjs
node tests/budget-race.mjs
compose --profile proof run --no-deps --rm --user "$(id -u):$(id -g)" load
python3 loadtest/format.py "$output/load.json" | tee "$output/load.md"
python3 tests/monitor.py
# Repeat against a warm cache and a full rolling analytics window.
node --test tests/integration.mjs
