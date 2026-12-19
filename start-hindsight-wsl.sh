#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
base="$HOME/.local/share/virtual-travel-agent"
mkdir -p "$base/state"
if [[ ! -x "$base/venv/bin/hindsight-api" ]]; then
  python3 -m venv "$base/venv"
  "$base/venv/bin/pip" install 'hindsight-api-slim[embedded-db,local-onnx]==1.3.2'
fi
export HOME="$base/state" HF_HOME="$base/state/hf" HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx
export HINDSIGHT_API_RERANKER_PROVIDER=rrf HINDSIGHT_API_TELEMETRY_ENABLED=false HINDSIGHT_API_RETAIN_EXTRACTION_MODE=chunks HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false
if [[ ${1:-} == --with-reflect ]]; then
  curl.exe -fsS --max-time 5 http://127.0.0.1:11434/api/version >/dev/null
  python3 ./ollama-loopback-wsl.py &
  bridge=$!
  trap 'kill "$bridge" 2>/dev/null || true' EXIT
  export HINDSIGHT_API_LLM_PROVIDER=ollama HINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:11435/v1
  export HINDSIGHT_API_LLM_MODEL=qwen3.5:4b-q4_K_M HINDSIGHT_API_LLM_REASONING_EFFORT=none
  export HINDSIGHT_API_LLM_OLLAMA_NUM_CTX=8192 HINDSIGHT_API_REFLECT_MAX_COMPLETION_TOKENS=256 HINDSIGHT_API_REFLECT_MAX_ITERATIONS=3 HINDSIGHT_API_REFLECT_LLM_MAX_RETRIES=1
else
  export HINDSIGHT_API_LLM_PROVIDER=none
fi
"$base/venv/bin/hindsight-api" --host 127.0.0.1 --port 8888
