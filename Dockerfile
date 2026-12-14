# syntax=docker/dockerfile:1
#
# Production image for bitcoin-tips-service.
#
# Chosen over a buildpack because the runtime requirement is precise: the service
# depends on Node's built-in `node:sqlite` (no flag needed from Node 22.13, but
# the API only settles from Node 24), so the Node version is pinned rather than
# inferred. The image is multi-stage so TypeScript and devDependencies never ship
# in the final layer.
#
# Node 24 is the active LTS line (supported to April 2028) and ships a
# `node:sqlite` whose `DatabaseSync` API the service uses.

# ---------------------------------------------------------------------------
# Build stage — compile TypeScript to dist/.
# ---------------------------------------------------------------------------
FROM node:24-slim AS build
WORKDIR /app

# Install with a clean, lockfile-reproducible tree. devDependencies are needed
# here because the TypeScript compiler is one of them.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------------------------------------------------------------------------
# Runtime stage — only the compiled output and the shipped data.
# ---------------------------------------------------------------------------
FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# The service has zero runtime dependencies, so no node_modules are copied. The
# compiled JavaScript, the UI assets and the curated seed corpus are the whole
# application.
COPY --from=build /app/dist ./dist
COPY public ./public
COPY data/seed-tips.json ./data/seed-tips.json
COPY config/sources.json ./config/sources.json
COPY package.json ./

# The database lives on a mounted volume at /data (writable, persistent). The
# image itself is read-only at runtime; /data is created here so a volume mount
# has a directory to land on and the process can write without root.
RUN mkdir -p /data && chown -R node:node /data
USER node

ENV HOST=0.0.0.0 \
    PORT=8787 \
    DATABASE_PATH=/data/bitcoin-tips.db \
    LOG_LEVEL=info \
    TRUST_PROXY=true

EXPOSE 8787

# Liveness probe against the service's own endpoint. Uses the container's Node,
# so no extra tooling is required in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
