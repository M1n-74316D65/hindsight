#!/bin/sh
# Render Vibe's generic OpenAI-compatible provider after run-harness.sh has installed Hindsight,
# then drive one headless prompt. Only dummy stub values are accepted; no user config is read.
set -eu

: "${HINDSIGHT_STUB_BASE_URL:?missing stub model base URL}"
: "${HINDSIGHT_E2E_VIBE_API_KEY:?missing dummy stub API key}"

VIBE_HOME="${VIBE_HOME:-${HOME}/.vibe}"
mkdir -p "$VIBE_HOME"
cat > "$VIBE_HOME/config.toml" <<EOF
active_model = "hindsight-e2e-stub"
enable_telemetry = false

[[providers]]
name = "llamacpp"
api_base = "${HINDSIGHT_STUB_BASE_URL}"
api_key_env_var = "HINDSIGHT_E2E_VIBE_API_KEY"
api_style = "openai"
backend = "generic"

[[models]]
name = "hindsight-e2e-stub"
alias = "hindsight-e2e-stub"
provider = "llamacpp"
max_context_length = 131072
EOF

# Keep unrelated instructions small: the stub echoes at most 20k characters, and the assertion
# must measure Hindsight's injected decision rather than truncation of Vibe's own system prompt.
cat > "$VIBE_HOME/e2e-system-prompt.md" <<'EOF'
You are a concise test assistant. Answer the user's question directly.
EOF

exec vibe --prompt "$1" \
  --model hindsight-e2e-stub \
  --auto-approve \
  --trust \
  --system-prompt-file "$VIBE_HOME/e2e-system-prompt.md"
