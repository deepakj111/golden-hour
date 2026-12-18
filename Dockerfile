FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY content ./content
COPY public ./public
COPY src ./src

USER node

EXPOSE 8080

CMD ["node", "src/server.js"]
