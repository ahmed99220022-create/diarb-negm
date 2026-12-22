FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package*.json ./
# Install scripts OFF in build (tsc needs no native code).
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
ENV NODE_ENV=production
# Exceptions group Ha #21: bake the backup-encryption REQUIREMENT
# (a boolean flag, never the key) into the production image so a
# forgotten platform env var cannot silently write a plaintext
# backup. Explicit platform override still wins for dev only;
# production env validation refuses false there.
ENV BACKUP_ENCRYPTION_REQUIRED=true
COPY package*.json ./
# Install scripts OFF, then rebuild ONLY allowlisted bcrypt.
# Trivy HIGH (25, external gate 2026-12-22) — fixed in-image, no
# .trivyignore: (1) CVE-2026-124747 in Alpine busybox/busybox-binsh/
# ssl_client 1.38.0-r9 (base digest is already the newest
# node:24-alpine) — apk floor >=1.38.0-r12, the first fixed build,
# fails the build loudly if the Alpine repo cannot satisfy it and
# does not rot when r12 is superseded; (2) 22 CVEs in tar 7.5.22
# bundled inside the base image's npm (not in package-lock; prod
# npm audit is 0) — npm/corepack are build-time tools only here:
# CMD and HEALTHCHECK run node directly and nothing at runtime
# spawns npm/npx, so strip them (and their shims) from the runtime
# image after install. The test/node assertions fail the build if
# a future base image changes this layout instead of silently
# re-shipping the vulnerable tar.
RUN npm ci --omit=dev --ignore-scripts && npm rebuild bcrypt \
  && npm cache clean --force \
  && apk add --no-cache 'busybox>=1.38.0-r12' \
       'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12' \
  && rm -rf /usr/local/lib/node_modules/npm \
       /usr/local/lib/node_modules/corepack /root/.npm \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/bin/corepack /usr/local/bin/yarn \
       /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx \
  && test ! -e /usr/local/lib/node_modules/npm \
  && test ! -e /usr/local/lib/node_modules/corepack \
  && test ! -e /usr/local/bin/npm && test ! -e /usr/local/bin/npx \
  && node --version
COPY --from=build /app/dist ./dist
# Ultimate-infra: run unprivileged. mail-outbox is the only path the
# app writes (dev/fallback mail sink) — pre-create it owned by node
# so dropping root cannot break that fallback.
RUN mkdir -p /app/mail-outbox && chown -R node:node /app
USER node
EXPOSE 3000
# Liveness only (/health never touches the DB); readiness is
# /health/ready for external probes. Uses Node's fetch — no curl/wget
# in the image. Platforms may override/ignore this; harmless either way.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
