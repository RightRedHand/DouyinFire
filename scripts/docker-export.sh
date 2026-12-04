#!/bin/sh
# 构建 x86_64 镜像并导出为离线包，拷到软路由上 `docker load` 即可。
# 在任意架构（包括 ARM 的 Mac / 服务器）上都能构建，不需要 QEMU。
#
#   sh scripts/docker-export.sh            # 产出 dist/douyinfire-amd64.tar.gz
#   PLATFORM=linux/arm64 sh scripts/docker-export.sh   # ARM 软路由 / 树莓派
set -eu
cd "$(dirname "$0")/.."

PLATFORM="${PLATFORM:-linux/amd64}"
ARCH="${PLATFORM#linux/}"
TAG="${TAG:-douyinfire:latest}"
OUT="dist/douyinfire-${ARCH}.tar.gz"

docker buildx build --platform "$PLATFORM" -t "$TAG" --load .
mkdir -p dist
docker save --platform "$PLATFORM" "$TAG" | gzip -9 > "$OUT"
ls -lh "$OUT"
echo
echo "拷到软路由后执行："
echo "  docker load -i $(basename "$OUT")"
echo "  docker compose up -d     # 或参考 README 的 docker run 命令"
