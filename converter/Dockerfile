FROM node:22-bookworm-slim

# Chromium 負責把 HTML 轉成 PDF；fonts-noto-cjk 提供繁體中文字型（Noto Sans/Serif CJK TC）
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-cjk fontconfig \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f

ENV CHROMIUM_PATH=/usr/bin/chromium PORT=3001 NODE_ENV=production
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs shopee.mjs ./
# 蝦皮代讀的登入狀態（docker-compose 掛成 volume）
RUN mkdir -p /data/shopee && chown -R node:node /data/shopee
USER node
EXPOSE 3001
CMD ["node", "server.mjs"]
