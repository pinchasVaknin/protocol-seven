# The game server on its own, for Railway (2026-12-25). RAILWAY.md is the walkthrough.
#
# Render keeps serving the page; this image holds only the process behind the WebSocket. Render's
# free plan gives that process 0.1 CPU and a live match wants more (see `render.yaml`).
#
# Railway builds a root Dockerfile without being told to. Render ignores this file, because its
# service is `runtime: node`.
#
# No GLB is needed here, and none can be had: Railway does not fetch Git LFS objects. So
# `.dockerignore` leaves `public/` out, and the build is the server bundle alone. The full gate
# (`npm run check`) audits those GLBs, so it stays on Render's build and on a developer's machine.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:server && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
# An empty STATIC_DIR serves no page. X-Real-IP is the header Railway's edge writes the visitor's
# address into; without it the per-address connection cap counts every player as the proxy.
# PORT comes from Railway. ALLOWED_ORIGINS has to be set there by hand: it is the page's address.
ENV STATIC_DIR="" \
    CLIENT_IP_HEADER=x-real-ip
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist-server ./dist-server
USER node
CMD ["node", "dist-server/serve.js"]
