# Build:  docker build -f deploy/Dockerfile -t folio .   (from the repository root)
FROM node:22-bookworm-slim AS web
WORKDIR /w
COPY web/package*.json ./
RUN npm ci
COPY web ./
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY server/package*.json ./
# tsx stays installed: the server runs from TypeScript sources (no separate compile step to drift from what the tests exercised)
RUN npm ci && npm cache clean --force
COPY server/src ./src
COPY server/migrations ./migrations
COPY server/scripts ./scripts
COPY server/tsconfig.json ./
COPY --from=web /w/dist ./web
COPY deploy/entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh
ENV WEB_DIST=/app/web PORT=3000 STORAGE_DIR=/data/files API_PREFIX=/api
RUN mkdir -p /data/files && chown node:node /data/files
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
