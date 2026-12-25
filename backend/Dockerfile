FROM node:22-alpine AS deps
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
WORKDIR /app
RUN addgroup -g 1001 -S app && adduser -u 1001 -S app -G app \
    && mkdir -p /app/.sandbox-workspaces \
    && chown -R app:app /app

COPY --from=deps --chown=app:app /app/backend/node_modules ./backend/node_modules
COPY --chown=app:app backend ./backend
COPY --chown=app:app sandbox ./sandbox

WORKDIR /app/backend
USER app:app

ENV NODE_ENV=production \
    PORT=4000

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/api/health || exit 1

CMD ["node", "src/server.js"]
