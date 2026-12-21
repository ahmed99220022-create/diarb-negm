# LEGACY / NOT production (supplychain 2026-12-21): this image unpacks
# a committed backend.tar.gz snapshot that is OLDER than backend/ and
# bypasses the normal source build. Prefer backend/Dockerfile. If this
# path is ever revived, regenerate the tarball from a reviewed commit
# and update backend.tar.gz.sha256 in the same commit — the build
# verifies the checksum and fails on any silent tarball change.
# Adv5-backup P2-3: current code refuses production boot without
# PLATFORM_BACKUP_ENABLED=true + BACKUP_ENCRYPTION_REQUIRED=true +
# a valid BACKUP_ENCRYPTION_KEY (or _KEY_FILE) — set them as Space
# secrets before reviving, or it fails closed at boot by design.
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY backend.tar.gz backend.tar.gz.sha256 ./
RUN sha256sum -c backend.tar.gz.sha256 && tar -xzf backend.tar.gz && rm backend.tar.gz backend.tar.gz.sha256
RUN npm ci --ignore-scripts && npm rebuild bcrypt
RUN npm run build
RUN npm prune --omit=dev
ENV NODE_ENV=production
RUN chown -R node:node /app
USER node
EXPOSE 7860
CMD ["node", "dist/main.js"]
