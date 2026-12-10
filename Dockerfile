# syntax=docker/dockerfile:1
# One image, two roles. By default it runs the server: the site, the API and the mining pool. With
# ROLE=keeper it runs the keeper. Dokploy runs the server as a Swarm service and updates it start-first,
# so the new version takes over before the old one stops (docs/DOKPLOY.md).
FROM node:26-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM dependencies AS build
COPY . .
# The hashed scripts and styles move aside; deploy/publish-static.mjs puts them back at start, next to
# the files of earlier builds.
RUN npm run build && mv apps/web/dist/assets static-build

FROM dependencies AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-slim AS app
WORKDIR /app
ENV NODE_ENV=production PORT=3000 TRUST_PROXY=1 NODE_NO_WARNINGS=1
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node apps/server ./apps/server
COPY --chown=node:node apps/keeper ./apps/keeper
COPY --chown=node:node packages ./packages
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node config ./config
COPY --chown=node:node deploy ./deploy
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=node:node /app/static-build ./static-build
# Mount points for Dokploy volumes: the database, earlier builds' static files, the keeper's sealed keys.
RUN mkdir -p data secrets apps/web/dist/assets && chown node:node data secrets apps/web/dist/assets
USER node
EXPOSE 3000
# Healthy includes "standby": during an update the new server waits for the old one to hand over the database.
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 CMD ["node", "deploy/healthcheck.mjs"]
CMD ["sh", "deploy/start.sh"]
