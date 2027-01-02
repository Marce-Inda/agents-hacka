#!/usr/bin/env bash
set -euo pipefail

# Helper para levantar y apagar un servidor vLLM OpenAI-compatible en Google Colab
# conectado de forma privada por túnel SSH (loopback 127.0.0.1) para el dashboard ECC.
#
# Uso:
#   ./scripts/dashboard/colab-gpu.sh usage
#   ./scripts/dashboard/colab-gpu.sh start [L4|A100|T4] [modelo] [puerto]
#   ./scripts/dashboard/colab-gpu.sh rehearsal [L4|A100|T4] [modelo] [puerto]
#   ./scripts/dashboard/colab-gpu.sh stop [L4|A100|T4|all]

CMD="${1:-help}"
TIER="${2:-L4}"
TIER_UPPER="$(printf '%s' "$TIER" | tr '[:lower:]' '[:upper:]')"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: falta '$1' en PATH." >&2
    exit 1
  fi
}

session_for() {
  case "$1" in
    L4)   echo "agents-hacka-l4" ;;
    A100) echo "agents-hacka-a100" ;;
    T4)   echo "agents-hacka-t4" ;;
    *)    echo "agents-hacka-$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" ;;
  esac
}

default_port_for() {
  case "$1" in
    A100) echo "8001" ;;
    *)    echo "8000" ;;
  esac
}

default_model_for() {
  case "$1" in
    A100) echo "Qwen/Qwen2.5-Coder-32B-Instruct-AWQ" ;;
    *)    echo "Qwen/Qwen2.5-VL-7B-Instruct" ;;
  esac
}

case "$CMD" in
  usage)
    require_cmd colab
    exec colab usage
    ;;

  stop)
    require_cmd colab
    if [ "$TIER_UPPER" = "ALL" ]; then
      for s in agents-hacka-l4 agents-hacka-a100 agents-hacka-t4; do
        colab stop -s "$s" 2>/dev/null || true
      done
      echo "Sesiones de Colab detenidas."
    else
      SESSION="$(session_for "$TIER_UPPER")"
      colab stop -s "$SESSION"
      echo "Sesión $SESSION detenida."
    fi
    ;;

  start)
    require_cmd colab
    require_cmd ssh

    SESSION="$(session_for "$TIER_UPPER")"
    MODEL="${3:-$(default_model_for "$TIER_UPPER")}"
    PORT="${4:-$(default_port_for "$TIER_UPPER")}"

    if [ ! -f "$HOME/.ssh/id_ed25519.pub" ] && [ ! -f "$HOME/.ssh/id_ecdsa.pub" ]; then
      echo "No se encontró clave SSH (~/.ssh/id_ed25519.pub). Créala primero con:" >&2
      echo "  ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519" >&2
      exit 1
    fi

    echo "[1/3] Creando/verificando sesión Colab '$SESSION' con GPU $TIER_UPPER..."
    if colab sessions 2>/dev/null | grep -Fq "$SESSION"; then
      echo "Reutilizando sesión existente '$SESSION'."
    else
      colab new -s "$SESSION" --gpu "$TIER_UPPER"
    fi

    EXTRA_VLLM_ARGS=""
    if [ "$TIER_UPPER" = "T4" ]; then
      EXTRA_VLLM_ARGS="--dtype half --max-model-len 8192"
    elif [ "$TIER_UPPER" = "L4" ]; then
      EXTRA_VLLM_ARGS="--max-model-len 16384"
    fi

    echo "[2/3] Verificando vLLM en venv aislado (/content/vllm-venv)..."
    colab ssh -s "$SESSION" -- bash -lc "
      set -e
      export PATH=\"\$HOME/.local/bin:\$PATH\"
      if [ ! -x /content/vllm-venv/bin/vllm ]; then
        if ! command -v uv >/dev/null 2>&1; then
          curl -LsSf https://astral.sh/uv/install.sh | sh
        fi
        uv venv --clear /content/vllm-venv
        uv pip install --python /content/vllm-venv/bin/python vllm
      fi
      echo 'vLLM listo en /content/vllm-venv/bin/vllm.'
    "

    echo "[3/3] Abriendo túnel SSH privado hacia http://127.0.0.1:${PORT}/v1 y arrancando vLLM ($MODEL)..."
    echo "      Configura en tu .env:"
    if [ "$TIER_UPPER" = "A100" ]; then
      echo "        ECC_DASHBOARD_LOCAL_STRONG_MODEL_URL=http://127.0.0.1:${PORT}/v1"
      echo "        ECC_DASHBOARD_LOCAL_STRONG_MODEL=${MODEL}"
    else
      echo "        ECC_DASHBOARD_MODEL_MODE=nvidia-direct"
      echo "        ECC_DASHBOARD_LOCAL_MODEL_URL=http://127.0.0.1:${PORT}/v1"
      echo "        ECC_DASHBOARD_LOCAL_MODEL=${MODEL}"
      echo "        ECC_DASHBOARD_LOCAL_PRIORITY=primary"
    fi
    echo "      Cuando veas 'Application startup complete', el servidor ya está listo."
    echo "      Al terminar, presiona Ctrl+C y apaga la GPU para no consumir CU:"
    echo "        ./scripts/dashboard/colab-gpu.sh stop ${TIER_UPPER}"
    echo ""

    exec ssh -t \
      -L "127.0.0.1:${PORT}:127.0.0.1:${PORT}" \
      -o "ProxyCommand=colab ssh --proxy-mode -s ${SESSION}" \
      -o StrictHostKeyChecking=no \
      -o UserKnownHostsFile=/dev/null \
      -o ServerAliveInterval=30 \
      root@colab \
      "/content/vllm-venv/bin/vllm serve '${MODEL}' --host 127.0.0.1 --port '${PORT}' --enable-auto-tool-choice --tool-call-parser hermes --gpu-memory-utilization 0.90 ${EXTRA_VLLM_ARGS}"
    ;;

  rehearsal)
    require_cmd colab
    require_cmd ssh
    require_cmd node

    SESSION="$(session_for "$TIER_UPPER")"
    MODEL="${3:-$(default_model_for "$TIER_UPPER")}"
    PORT="${4:-$(default_port_for "$TIER_UPPER")}"
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

    EXTRA_VLLM_ARGS=""
    if [ "$TIER_UPPER" = "T4" ]; then
      EXTRA_VLLM_ARGS="--dtype half --max-model-len 8192"
    elif [ "$TIER_UPPER" = "L4" ]; then
      EXTRA_VLLM_ARGS="--max-model-len 16384"
    fi

    TUNNEL_PID=""
    cleanup() {
      echo ""
      echo "[cleanup] Cerrando túnel SSH y apagando sesión Colab '$SESSION'..."
      if [ -n "$TUNNEL_PID" ]; then
        kill "$TUNNEL_PID" 2>/dev/null || true
      fi
      colab stop -s "$SESSION" 2>/dev/null || true
      colab usage || true
    }
    trap cleanup EXIT INT TERM

    echo "[ensayo] Preparando sesión Colab '$SESSION' con GPU $TIER_UPPER..."
    if ! colab sessions 2>/dev/null | grep -Fq "$SESSION"; then
      colab new -s "$SESSION" --gpu "$TIER_UPPER"
    fi

    echo "[ensayo] Verificando vLLM en venv aislado (/content/vllm-venv)..."
    colab ssh -s "$SESSION" -- bash -lc "
      set -e
      export PATH=\"\$HOME/.local/bin:\$PATH\"
      if [ ! -x /content/vllm-venv/bin/vllm ]; then
        if ! command -v uv >/dev/null 2>&1; then
          curl -LsSf https://astral.sh/uv/install.sh | sh
        fi
        uv venv --clear /content/vllm-venv
        uv pip install --python /content/vllm-venv/bin/python vllm
      fi
    "

    echo "[ensayo] Levantando túnel SSH + vLLM ($MODEL) en 127.0.0.1:${PORT}..."
    ssh \
      -L "127.0.0.1:${PORT}:127.0.0.1:${PORT}" \
      -o "ProxyCommand=colab ssh --proxy-mode -s ${SESSION}" \
      -o StrictHostKeyChecking=no \
      -o UserKnownHostsFile=/dev/null \
      -o ServerAliveInterval=30 \
      root@colab \
      "/content/vllm-venv/bin/vllm serve '${MODEL}' --host 127.0.0.1 --port '${PORT}' --enable-auto-tool-choice --tool-call-parser hermes --gpu-memory-utilization 0.90 ${EXTRA_VLLM_ARGS}" \
      >/tmp/colab-rehearsal-vllm.log 2>&1 &
    TUNNEL_PID=$!

    ECC_DASHBOARD_LOCAL_MODEL_URL="http://127.0.0.1:${PORT}/v1" \
    ECC_DASHBOARD_LOCAL_MODEL="${MODEL}" \
    node "${SCRIPT_DIR}/colab-smoke-test.cjs"
    ;;

  *)
    cat <<'EOF'
Uso:
  ./scripts/dashboard/colab-gpu.sh usage
  ./scripts/dashboard/colab-gpu.sh start [L4|A100|T4] [modelo] [puerto]
  ./scripts/dashboard/colab-gpu.sh rehearsal [L4|A100|T4] [modelo] [puerto]
  ./scripts/dashboard/colab-gpu.sh stop [L4|A100|T4|all]

Ejemplos:
  ./scripts/dashboard/colab-gpu.sh rehearsal L4
  ./scripts/dashboard/colab-gpu.sh start L4 Qwen/Qwen2.5-VL-7B-Instruct 8000
  ./scripts/dashboard/colab-gpu.sh start L4 Qwen/Qwen2.5-Coder-14B-Instruct-AWQ 8000
  ./scripts/dashboard/colab-gpu.sh start A100 Qwen/Qwen2.5-Coder-32B-Instruct-AWQ 8001
  ./scripts/dashboard/colab-gpu.sh stop all
EOF
    ;;
esac
