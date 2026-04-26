FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY game.js server.js ./
EXPOSE 8000
CMD ["node", "server.js"]
