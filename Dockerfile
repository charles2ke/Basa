# Basa API server + static frontend in one image.
#   docker build -t basa .
#   docker run -p 3000:3000 -e BASA_API_TOKEN=change-me -v basa-data:/data basa
FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    BASA_DB_PATH=/data/basa.sqlite \
    BASA_STATIC_DIR=/app

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/src ./src
COPY index.html app.js care.js care-ui.js db.js i18n.js sw.js styles.css manifest.webmanifest icon.svg /app/
COPY vendor/pouchdb.min.js vendor/tailwind.min.css /app/vendor/

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

CMD ["sh", "-c", "case \"${HOST:-127.0.0.1}\" in 127.0.0.1|::1|localhost) ;; *) if [ -z \"$BASA_API_TOKEN\" ]; then echo 'BASA_API_TOKEN is required when listening on a non-loopback address' >&2; exit 1; fi ;; esac; exec node src/index.ts"]
