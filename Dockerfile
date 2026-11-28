# ---- 构建阶段：安装依赖并产出静态资源 ----
FROM node:22-alpine AS builder
WORKDIR /app

# 优先利用层缓存：先拷贝依赖清单
COPY package.json package-lock.json* .npmrc ./
RUN npm ci --cache /tmp/npm-cache || npm install --cache /tmp/npm-cache

# 拷贝源码并构建
COPY . .
RUN npm run build

# ---- 运行阶段：nginx 托管纯静态产物 ----
FROM nginx:1.27-alpine AS runtime
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1
CMD ["nginx", "-g", "daemon off;"]
