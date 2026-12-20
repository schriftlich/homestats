# 1. Oberfläche (Milkdown-Editor) bauen
FROM node:22-slim AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend ./
RUN npm run build

# 2. Backend
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NOTIZEN_DATA_DIR=/data \
    NOTIZEN_HOME=/storage \
    NOTIZEN_EXTERNAL=/external \
    TZ=Europe/Berlin

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY notizen ./notizen
COPY --from=frontend /src/notizen/static/dist ./notizen/static/dist

# Läuft als root, damit auch externe Platten mit anderem Besitzer beschreibbar sind.
# Neue Dateien bekommen den Besitzer des Ordners darüber (siehe owner.py).
RUN mkdir -p /data /storage /external
VOLUME /data
EXPOSE 8080

ARG VERSION=dev
ENV NOTIZEN_VERSION=${VERSION}

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=4)"

CMD ["uvicorn", "notizen.main:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*"]
