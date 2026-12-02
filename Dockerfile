# amd64 only: Google Chrome has no Linux arm64 build.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
# No dependency has an install script; Chrome is installed in the runtime stage.
RUN npm ci
COPY src ./src
RUN npx tsc -p . && npm prune --omit=dev

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Xvfb gives the headed Chrome a virtual display (xvfb-run needs xauth). tini reaps Chrome's child processes. Fonts make
# pages render like a normal desktop. Google Chrome stable (with its system dependencies) comes from patchright's
# installer, which uses Google's apt repository.
RUN apt-get update \
  && apt-get install -y --no-install-recommends xvfb xauth tini fonts-liberation fonts-noto-color-emoji ca-certificates \
  && npx patchright install --with-deps chrome \
  && rm -rf /var/lib/apt/lists/*

# The node user is uid 1000. HOME (Chrome's config and crash dirs) and /tmp (profile, X auth) must be writable; the
# Kubernetes manifest mounts emptyDirs there because the root filesystem is read-only.
USER node
ENV HOME=/home/node
EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--", "xvfb-run", "--auto-servernum", "--server-args=-screen 0 1920x1080x24 -nolisten tcp", "node", "dist/server.js"]
