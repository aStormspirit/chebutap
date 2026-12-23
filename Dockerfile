# syntax=docker/dockerfile:1

FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.ts tsconfig*.json ./
COPY public ./public
COPY src ./src

# USDT <-> FDFI exchange: public contract address and its network (testnet | mainnet).
ARG VITE_EXCHANGE_ADDRESS=kQBZBAZ6KmOXkuLxY-OHrQxHrnKmlApMH36aBbmgVbTHL4lD
ARG VITE_EXCHANGE_NETWORK=testnet
ENV VITE_EXCHANGE_ADDRESS=$VITE_EXCHANGE_ADDRESS VITE_EXCHANGE_NETWORK=$VITE_EXCHANGE_NETWORK

RUN npm run build

FROM nginx:1.27-alpine AS runtime
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
