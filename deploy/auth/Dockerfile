# fleet-auth —— 认证服务镜像
#
# 只依赖一个 pg，所以没有构建工具链、没有编译步骤、没有多阶段构建的必要。
# 镜像里除了 node 本身就只有 14 个包，构建出来约 140MB（基本是基础镜像的体量）。
FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

# 换国内源：NAS 上实测 registry.npmmirror.com 273ms、registry.npmjs.org 2150ms
RUN npm config set registry https://registry.npmmirror.com

# 先只拷依赖清单，让这层能被缓存 —— 改 server.js 不会触发重装依赖
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./

EXPOSE 3000

# node 这个内置用户 uid=1000，服务不写盘，没必要用 root
USER node

# node 20 自带全局 fetch，不用为了个探活再装 curl
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
