FROM node:24.12.0-bookworm-slim
WORKDIR /app
COPY whatsapp/package.json whatsapp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY whatsapp/ ./
CMD ["sh", "-c", "node migrate.ts && exec node server.ts"]
