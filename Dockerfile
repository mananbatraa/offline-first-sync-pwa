# syntax=docker/dockerfile:1

# ---- build: install all deps, bundle the server and build the PWA ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci
COPY packages/core packages/core
COPY server server
COPY client client
RUN npm run build

# ---- runtime: the bundled server, its one runtime dependency (ws) and the PWA ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --omit=dev --workspace server --include-workspace-root=false --ignore-scripts \
  && npm cache clean --force \
  && mkdir -p /data && chown node:node /data
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/client/dist client/dist

ENV HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/sync.db \
    STATIC_DIR=/app/client/dist
VOLUME ["/data"]
EXPOSE 8787
USER node
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/dist/main.js"]
