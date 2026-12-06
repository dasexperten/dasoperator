FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) codex_arch=x64 ;; \
      arm64) codex_arch=arm64 ;; \
      *) exit 1 ;; \
    esac && \
    npm install --global --no-fund --no-audit --omit=optional --fetch-retries=1 --fetch-timeout=180000 \
      @openai/codex@0.174.0 "@openai/codex-linux-${codex_arch}@npm:@openai/codex@0.174.0-linux-${codex_arch}" && \
    codex --version
WORKDIR /app
COPY native.mjs server.mjs cloud-start.mjs ./
USER node
ENV CODEX_HOME=/home/node/.codex
EXPOSE 8080
CMD ["node", "cloud-start.mjs"]
