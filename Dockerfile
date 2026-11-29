# Optional: run one environment as a container.
#   docker build -t swift-pos:1.0.0 .
#   docker run -p 4000:4000 -e APP_ENV=production -e PORT=4000 swift-pos:1.0.0
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY config ./config
ENV APP_ENV=production
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s CMD wget -qO- http://localhost:${PORT:-4000}/health || exit 1
CMD ["node", "src/server.js"]
