#!/usr/bin/env bash
set -euo pipefail

# voyageai (and historically chromadb) currently cap at python<3.14, so
# binding the venv to whatever `python3` happens to point at on the host
# breaks fresh clones on machines that already moved to 3.14. Prefer the
# explicit 3.13 / 3.12 binaries if present; fall back to `python3` only
# as a last resort and let pip surface the real "no matching distribution"
# error when versions march on past us.
PYTHON_BIN="${PYTHON:-}"
if [[ -z "$PYTHON_BIN" ]]; then
  for candidate in python3.13 python3.12 python3; do
    if command -v "$candidate" >/dev/null 2>&1; then
      PYTHON_BIN="$candidate"
      break
    fi
  done
fi
echo "Using $PYTHON_BIN ($($PYTHON_BIN --version)) for .venv-engine"

"$PYTHON_BIN" -m venv .venv-engine
./.venv-engine/bin/python -m pip install --upgrade pip
# pyproject.toml ships only the minimal "library" deps (fastapi, pydantic,
# sqlalchemy, networkx). The runtime needs psycopg2-binary to talk to
# Postgres, plus chromadb/voyageai/openai for the AI endpoints. Install
# requirements.txt FIRST so those land in the venv, then editable-install
# the package itself so source edits hot-reload without re-pip-installing.
./.venv-engine/bin/python -m pip install -r services/scheduler-engine/requirements.txt
./.venv-engine/bin/python -m pip install -e services/scheduler-engine
