# Panelkeeper controller. Build from the repo root:
#   docker build -t panelkeeper/controller .
# Node runs the TypeScript sources directly (type stripping), so there is no compile step.

FROM node:24-slim AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/detect/package.json packages/detect/
COPY packages/agent-core/package.json packages/agent-core/
COPY tools/simulator/package.json tools/simulator/
COPY controller/package.json controller/
RUN pnpm install --frozen-lockfile --prod --filter @panelkeeper/controller... \
  # ONNX Runtime ships every platform's binaries (300 MB); keep this image's own (x64 or arm64).
  && case $(uname -m) in aarch64) arch=arm64 ;; *) arch=x64 ;; esac \
  && for d in node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*; do \
       find "$d" -mindepth 2 -maxdepth 2 -type d ! -path "$d/linux/$arch" -exec rm -r {} +; \
     done

FROM node:24-slim
# Links the GHCR package to the repo.
LABEL org.opencontainers.image.source=https://github.com/thomassidor/panelkeeper \
      org.opencontainers.image.description="Panelkeeper controller"
ENV NODE_ENV=production PK_DATA_DIR=/data PK_PORT=8470
# No usage data from ONNX Runtime to Microsoft. The code sets it too; this covers anything else.
ENV ORT_DISABLE_TELEMETRY=1
# Encodes live video.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app /app
COPY packages/protocol/src packages/protocol/src
COPY packages/detect/src packages/detect/src
COPY packages/detect/model packages/detect/model
COPY controller/src controller/src
# The commands hash-password, forget-password, forget-update-key and demo. The demo needs the simulated tablets.
COPY controller/bin /usr/local/bin
COPY controller/scripts/hash-password.ts controller/scripts/forget-password.ts \
  controller/scripts/forget-update-key.ts controller/scripts/demo.ts controller/scripts/local-config.ts controller/scripts/
COPY packages/agent-core/src packages/agent-core/src
COPY tools/simulator/src tools/simulator/src
COPY tools/simulator/screens tools/simulator/screens
RUN mkdir -p /data && chown node:node /data
# Which build this is, for /healthz.
ARG PK_BUILD=
ENV PK_BUILD=$PK_BUILD
USER node
VOLUME /data
EXPOSE 8470 8554
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PK_PORT||8470)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
WORKDIR /app/controller
CMD ["node", "--conditions=panelkeeper-source", "src/main.ts"]
