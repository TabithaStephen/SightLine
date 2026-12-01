# Sightline API + dashboard + practice site.
#
# NOTE: the Chrome extension cannot run in a container — it loads into the
# Chrome on your own machine. This image is for the server side only. The
# extension points at http://localhost:4517, so publish that port as-is.

FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY web ./web
COPY demo ./demo
COPY scripts ./scripts

# Activity + preferences live here; mount a volume to keep them between runs.
RUN mkdir -p /app/data
VOLUME ["/app/data"]

ENV NODE_ENV=production
EXPOSE 4517 7731

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:4517/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENV HOST=0.0.0.0

CMD ["node", "scripts/run-all.mjs"]
