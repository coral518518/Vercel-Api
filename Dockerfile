FROM node:22-slim

WORKDIR /app

# 全局安装官方 CCode CLI（常驻容器供中转调用，需 glibc 环境）
RUN npm install -g @ccode-si/cli && npm cache clean --force

# 拷贝项目文件
COPY package.json ./
COPY api/ ./api/
COPY lib/ ./lib/
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["sh", "-c", "printf 'nameserver 1.1.1.1\\nnameserver 8.8.8.8\\n' > /etc/resolv.conf 2>/dev/null || true; exec node server.js"]
