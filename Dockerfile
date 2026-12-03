FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV SUBSCRIPTIONS_FILE=/app/data/subscriptions.json
CMD ["node", "src/index.js"]
