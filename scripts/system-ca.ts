// Node 访问 https 默认只信任自带的 CA 包；公司内网证书、代理根证书装在系统的证书库里要用这个补上。
// 以前靠 npm 脚本里的 NODE_OPTIONS=--use-system-ca，那个写法在 Windows 的 cmd 下不生效，改成入口里调一次。
import tls from 'node:tls';

export function trustSystemCA(): void {
  tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);
}
