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

# 用配置文件写扩展项而不是 -addext：macOS 自带的 LibreSSL 和新版 OpenSSL 都认。
cat > "$work/req.cnf" <<EOF
[ req ]
distinguished_name = dn
x509_extensions = v3_req
prompt = no

[ dn ]
CN = $NAME

[ v3_req ]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "$work/key.pem" -out "$work/cert.pem" \
  -config "$work/req.cnf" 2>/dev/null

# macOS 的 security import 对 OpenSSL 3 默认的 PBES2/AES-256 + SHA-256 MAC 会报
# 「MAC verification failed during PKCS12 import」。显式用 3DES + SHA-1 MAC（老格式）最稳。
p12_extra=()
p12_help="$(openssl pkcs12 -help 2>&1 || true)"
if printf '%s' "$p12_help" | grep -q -- '-certpbe'; then
  p12_extra+=(-certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES)
fi
if printf '%s' "$p12_help" | grep -q -- '-macalg'; then
  p12_extra+=(-macalg sha1)
fi

openssl pkcs12 -export -name "$NAME" -inkey "$work/key.pem" -in "$work/cert.pem" \
  -out "$work/identity.p12" -passout "pass:$password" "${p12_extra[@]}"
# -A 允许 codesign 等本机程序直接使用这把私钥，不再弹「想要访问钥匙串中的密钥」对话框；
# 没有 Apple 团队 ID 的自签名证书 --deep 签名时逐项弹框会把非交互环境卡死。
security import "$work/identity.p12" -k "$KEYCHAIN" -P "$password" -A

# 新导入的私钥分区名单不含 codesign，不更新的话打包时 codesign 会弹框等授权（非交互环境直接卡住）。
# 这一步系统会要求输入一次登录钥匙串密码（输入时不显示），只做一次。
echo "最后一步：请输入一次登录钥匙串密码，让 codesign 以后可以免确认使用这张证书（输入时不显示）。"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s "$KEYCHAIN" >/dev/null

echo "已创建证书「$NAME」。之后 npm run desktop:pack 会用它签名。"
