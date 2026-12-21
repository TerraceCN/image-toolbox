FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit --fetch-retries 2
FROM dependencies AS build
COPY index.html tsconfig.json vite.config.js offline.mjs ./
COPY src ./src
COPY wasm ./wasm
RUN npm run build
FROM caddy:2-alpine
COPY --from=build /app/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
EXPOSE 80
