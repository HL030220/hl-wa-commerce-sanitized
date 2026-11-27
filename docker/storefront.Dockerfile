FROM node:24.12.0-bookworm-slim
WORKDIR /app
COPY storefront/package.json storefront/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY storefront/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]
