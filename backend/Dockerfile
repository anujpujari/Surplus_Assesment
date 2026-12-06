# One image, three roles: `migrate`, `api` and `worker` differ only by command.
FROM node:22-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Full dependency set: used to build, and by the `test` compose service.
FROM base AS dev
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig*.json jest.config.js ./
COPY src ./src
COPY test ./test
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY prisma ./prisma
RUN npx prisma generate
COPY --from=dev /app/dist ./dist
USER node
CMD ["node", "dist/api/main.js"]
