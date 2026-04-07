FROM python:3.12-slim AS base
WORKDIR /app

# ── Install deps ───────────────────────────────
COPY services/scheduler-engine/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# ── Copy source ────────────────────────────────
COPY services/scheduler-engine/app ./app

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')" || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
