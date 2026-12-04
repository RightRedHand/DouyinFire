# syntax=docker/dockerfile:1
#
# 抖音自动续火花助手 — 精简镜像
#
# 思路：
#   - 不用 Playwright 自带的 ~600MB Chromium，改用 Alpine 系统包 chromium（musl，体积小一半以上）
#   - 最终镜像 FROM scratch，只装运行所需的 apk 包（nodejs、chromium、中文字体、时区）
#   - 所有构建步骤都跑在「构建机原生架构」上（apk --root --arch 交叉安装），
#     不需要 QEMU 也能在 ARM 机器上产出 x86_64 镜像，反之亦然
#
# 构建 x86_64（软路由）镜像：
#   docker buildx build --platform linux/amd64 -t douyinfire:latest --load .

ARG ALPINE_VERSION=3.23

# ---------------------------------------------------------------- 1) 依赖
FROM --platform=$BUILDPLATFORM alpine:${ALPINE_VERSION} AS deps
RUN apk add --no-cache nodejs npm
WORKDIR /app
COPY package.json package-lock.json ./
# 依赖都是纯 JS（express / playwright），可以在构建机架构上安装
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/playwright-core/lib/vite \
           node_modules/playwright-core/types \
           node_modules/playwright/types \
 && find node_modules \( -name '*.md' -o -name '*.d.ts' -o -name '*.map' -o -name 'LICENSE*' -o -name 'CHANGELOG*' \) -type f -delete

# ---------------------------------------------------------------- 2) 目标架构 rootfs
FROM --platform=$BUILDPLATFORM alpine:${ALPINE_VERSION} AS rootfs
ARG TARGETARCH
RUN apk add --no-cache pax-utils
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) APK_ARCH=x86_64 ;; \
      arm64) APK_ARCH=aarch64 ;; \
      *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    mkdir -p /rootfs/etc/apk; \
    cp /etc/apk/repositories /rootfs/etc/apk/; \
    apk add --no-cache --no-scripts --initdb \
        --root /rootfs --arch "$APK_ARCH" \
        --keys-dir /usr/share/apk/keys/"$APK_ARCH" \
        --repositories-file /etc/apk/repositories \
        alpine-baselayout-data busybox busybox-binsh musl-utils ca-certificates-bundle tzdata \
        nodejs chromium font-wqy-zenhei; \
    # 目标架构的安装脚本无法在构建机上执行，手动补上必要的部分
    cp /rootfs/usr/share/zoneinfo/Asia/Shanghai /rootfs/etc/localtime; \
    echo 'Asia/Shanghai' > /rootfs/etc/timezone; \
    # busybox 的 applet 软链接本该由安装脚本生成；构建机与目标同一 Alpine 版本，直接照抄列表
    for a in $(busybox --list-full); do \
      [ -e "/rootfs/$a" ] || ln -s /bin/busybox "/rootfs/$a"; \
    done; \
    # 精简 1：无头 Chromium 用 SwiftShader 软件渲染，用不到 Mesa GPU 驱动链（LLVM ≈160MB）
    rm -rf /rootfs/usr/lib/libLLVM* /rootfs/usr/lib/libgallium* \
           /rootfs/usr/lib/gbm /rootfs/usr/lib/dri; \
    # 精简 2：at-spi2-core 拉进来的 Python、PipeWire/SPA 插件、图标、硬件 ID 库
    rm -rf /rootfs/usr/lib/python3* /rootfs/usr/lib/libpython3* /rootfs/usr/bin/python3* \
           /rootfs/usr/lib/pipewire-0.3 /rootfs/usr/lib/spa-0.2 \
           /rootfs/usr/share/icons /rootfs/usr/share/misc; \
    # 精简 3：apk 数据库、文档、Chromium 多余语言包
    rm -rf /rootfs/lib/apk /rootfs/var/cache/apk/* /rootfs/etc/apk \
           /rootfs/usr/share/man /rootfs/usr/share/doc /rootfs/usr/share/info \
           /rootfs/usr/include; \
    find /rootfs/usr/lib/chromium/locales -type f ! -name 'zh-CN.pak' ! -name 'en-US.pak' -delete; \
    # 只保留 Asia/Shanghai 和 UTC 时区
    find /rootfs/usr/share/zoneinfo -mindepth 1 -maxdepth 1 ! -name Asia ! -name UTC ! -name Etc -exec rm -rf {} +; \
    find /rootfs/usr/share/zoneinfo/Asia -mindepth 1 ! -name Shanghai -exec rm -rf {} +; \
    mkdir -p /rootfs/tmp && chmod 1777 /rootfs/tmp; \
    # 校验：精简后每个 ELF 的 DT_NEEDED 都必须还能找到，否则构建失败
    missing=$(scanelf -RBqn /rootfs/usr /rootfs/lib | awk '{print $1}' | tr ',' '\n' | sort -u | while read -r lib; do \
      [ -z "$lib" ] && continue; \
      [ -e "/rootfs/lib/$lib" ] || [ -e "/rootfs/usr/lib/$lib" ] || [ -e "/rootfs/usr/lib/chromium/$lib" ] || [ -e "/rootfs/usr/lib/pulseaudio/$lib" ] || echo "$lib"; \
    done); \
    if [ -n "$missing" ]; then echo "缺少动态库: $missing" >&2; exit 1; fi

# ---------------------------------------------------------------- 3) 运行镜像
FROM scratch
COPY --from=rootfs /rootfs/ /
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    LANG=zh_CN.UTF-8 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    DOUYINFIRE_CHROMIUM_PATH=/usr/lib/chromium/chromium \
    DOUYINFIRE_HOST=0.0.0.0 \
    DOUYINFIRE_PORT=8787 \
    DOUYINFIRE_DATA_DIR=/data \
    DOUYINFIRE_REMOTE_VERIFY=1

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "require('http').get('http://127.0.0.1:'+(process.env.DOUYINFIRE_PORT||8787)+'/api/accounts',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

STOPSIGNAL SIGTERM
CMD ["node", "src/index.js"]
