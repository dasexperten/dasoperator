FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
# Official Claude Code CLI, pinned. The release decides which Sonnet the alias means: 2.1.358 = Sonnet 5.6. Sign-in is the Claude subscription token, never an API key.
RUN npm install --global --no-fund --no-audit @anthropic-ai/claude-code@2.1.358 && claude --version
WORKDIR /app
COPY native.mjs server.mjs cloud-start.mjs ./
USER node
ENV DISABLE_AUTOUPDATER=1
EXPOSE 8080
CMD ["node", "cloud-start.mjs"]
