FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY checker.js ./
EXPOSE 8002
CMD ["node", "checker.js"]
