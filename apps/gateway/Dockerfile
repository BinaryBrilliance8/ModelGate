FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*
FROM base AS build
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund && npm run generate
COPY . .
RUN npm run typecheck && npm run lint && npm test && npm run build
RUN npm prune --omit=dev --no-audit --no-fund
FROM base
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY package.json .
USER node
CMD ["sh","-ec","./node_modules/.bin/prisma migrate deploy && exec node dist/main.js"]
