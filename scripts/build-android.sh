#!/usr/bin/env bash
# 构建手机 App 的安装包：android/ → dist/android/xiaohei.apk。
# 工具链默认装在用户目录下，不需要 sudo，不碰系统；要用别的位置，设 JAVA_HOME / ANDROID_HOME 覆盖：
#   JDK 17      ~/.local/share/xiaohei-android/jdk/Contents/Home
#   Android SDK ~/Library/Android/sdk
# 签名密钥在 ~/.config/xiaohei/android-signing.properties（仓库外）。没有时退回调试签名，能装，但不能覆盖正式签名的包。
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
export JAVA_HOME="${JAVA_HOME:-$HOME/.local/share/xiaohei-android/jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"

if [ ! -x "$JAVA_HOME/bin/java" ]; then
  echo "找不到 JDK 17：$JAVA_HOME" >&2
  echo "见 README「手机 App」一节的工具链安装方法。" >&2
  exit 1
fi
if [ ! -d "$ANDROID_HOME/platforms" ]; then
  echo "找不到 Android SDK：$ANDROID_HOME" >&2
  exit 1
fi

cd "$root/android"
# 单元测试和静态检查先过，再出包：出了包又装不上或者一点就崩，比测试红着更难查。
./gradlew --no-daemon :app:testDebugUnitTest :app:lintRelease :app:assembleRelease

mkdir -p "$root/dist/android"
cp app/build/outputs/apk/release/app-release.apk "$root/dist/android/xiaohei.apk"
echo
echo "已生成 dist/android/xiaohei.apk（$(du -h "$root/dist/android/xiaohei.apk" | cut -f1)）"
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --print-certs "$root/dist/android/xiaohei.apk" | grep -E "certificate (DN|SHA-256)"
