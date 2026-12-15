#!/usr/bin/env bash
# Installs the tools `make dev` needs. Dependencies and services are set up by `make dev` itself.
set -euo pipefail

curl -LsSf https://astral.sh/uv/install.sh | sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc

sudo corepack enable
cd "$(dirname "$0")/.."
(cd frontend && corepack prepare --activate) || true
