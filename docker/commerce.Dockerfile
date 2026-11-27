FROM node:24.12.0-bookworm-slim
WORKDIR /app
COPY commerce/package.json commerce/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY commerce/ ./
RUN DATABASE_URL=postgresql://build:build@127.0.0.1/build \
    REDIS_URL=redis://127.0.0.1:6379 \
    JWT_SECRET=build-only-jwt-secret-never-used-at-runtime \
    COOKIE_SECRET=build-only-cookie-secret-never-used-at-runtime \
    CHECKOUT_SIGNING_SECRET=build-only-checkout-secret-never-used-at-runtime \
    npm run build
COPY docker/start-commerce.sh /usr/local/bin/start-commerce
RUN sed -i 's/\r$//' /usr/local/bin/start-commerce && chmod +x /usr/local/bin/start-commerce
CMD ["start-commerce"]
