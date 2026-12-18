#!/bin/bash
# 在登录钥匙串里创建只给本机打包用的自签名代码签名证书「Xiaohei Local Signing」。用法：npm run desktop:cert
# 有了固定的签名身份，重新打包后辅助功能授权和钥匙串访问都不会失效（ad-hoc 签名每次打包都会变）。
# 私钥只在登录钥匙串里，只允许 /usr/bin/codesign 免确认使用。删除：钥匙串访问 › 我的证书 › 删掉「Xiaohei Local Signing」。
set -euo pipefail

NAME="Xiaohei Local Signing"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

if security find-identity -p codesigning "$KEYCHAIN" | grep -q "\"$NAME\""; then
  echo "证书「$NAME」已存在，不用重复创建"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
password="$(openssl rand -hex 16)"

openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "$work/key.pem" -out "$work/cert.pem" -subj "/CN=$NAME" \
  -addext "basicConstraints=critical,CA:false" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=critical,codeSigning" 2>/dev/null
openssl pkcs12 -export -name "$NAME" -inkey "$work/key.pem" -in "$work/cert.pem" \
  -out "$work/identity.p12" -passout "pass:$password"
security import "$work/identity.p12" -k "$KEYCHAIN" -P "$password" -T /usr/bin/codesign

echo "已创建证书「$NAME」。之后 npm run desktop:pack 会用它签名。"
