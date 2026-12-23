# The tablet tool (docs/03-controller.md Decision 41): the tablets' software, signed by nobody, and
# what signs it with your own keys and builds the Linux USB installer. Build from the repo root:
#   tools/tablets/software.sh
#   docker build -f tools/tablets/Dockerfile --build-context software=tools/tablets/dist/software \
#     -t panelkeeper:tablets .

FROM node:24-slim AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY tools/tablets/package.json tools/tablets/
RUN pnpm install --frozen-lockfile --prod --filter @panelkeeper/tablets...

FROM node:24-slim
LABEL org.opencontainers.image.source=https://github.com/thomassidor/panelkeeper \
      org.opencontainers.image.description="Panelkeeper tablet tool"
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    apksigner ca-certificates default-jre-headless openssl python3 tzdata xorriso \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app /app
COPY packages/protocol/src packages/protocol/src
COPY agent-linux/package.json agent-linux/
COPY agent-linux/scripts/new-key.ts agent-linux/scripts/pack.ts agent-linux/scripts/sign.ts \
  agent-linux/scripts/update-key.ts agent-linux/scripts/
COPY agent-android/scripts/keystore.ts agent-android/scripts/
# Those scripts find the protocol package as they do in a checkout.
RUN mkdir -p agent-linux/node_modules/@panelkeeper \
  && ln -s /app/packages/protocol agent-linux/node_modules/@panelkeeper/protocol
COPY installer-linux installer-linux
COPY tools/tablets/src tools/tablets/src
COPY --from=software . software
ENTRYPOINT ["node", "--conditions=panelkeeper-source", "/app/tools/tablets/src/cli.ts"]
