FROM node:22-alpine
WORKDIR /app

COPY --chown=node:node runner ./runner
COPY --chown=node:node sandbox/seccomp-profile.json ./sandbox/seccomp-profile.json

WORKDIR /app/runner
ENV NODE_ENV=production \
    RUNNER_PORT=5000

EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5000/health || exit 1

CMD ["node", "server.js"]
