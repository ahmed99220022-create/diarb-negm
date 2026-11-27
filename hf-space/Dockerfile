FROM node:24-alpine
WORKDIR /app
COPY backend.tar.gz .
RUN tar -xzf backend.tar.gz && rm backend.tar.gz
RUN npm ci
RUN npm run build
RUN npm prune --omit=dev
ENV NODE_ENV=production
EXPOSE 7860
CMD ["node", "dist/main.js"]
