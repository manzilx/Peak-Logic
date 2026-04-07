#!/usr/bin/env bash
set -euo pipefail

python3 -m venv .venv-engine
./.venv-engine/bin/python -m pip install --upgrade pip
./.venv-engine/bin/python -m pip install -e services/scheduler-engine
