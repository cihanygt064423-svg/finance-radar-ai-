FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY index.html ./public/index.html
ENV NODE_ENV=production
EXPOSE 10000
CMD ["npm","start"]
