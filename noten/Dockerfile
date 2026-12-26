FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NOTEN_DATA_DIR=/data \
    TZ=Europe/Berlin

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY noten ./noten

RUN mkdir -p /data && chown 1000:1000 /data
USER 1000:1000
VOLUME /data
# 8080 = HTTP (hinter dem Umbrel-Proxy), 8443 = HTTPS (für Mikrofon und MIDI)
EXPOSE 8080 8443

ARG VERSION=dev
ENV NOTEN_VERSION=${VERSION}

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=4)"

CMD ["python", "-m", "noten"]
