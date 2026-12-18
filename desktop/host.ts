import tls from 'node:tls';

// 系统证书库里的根证书（公司内网证书、代理证书）要显式加进来：Node 默认只信任自带的 CA 包。
// 入口脚本和主进程也各自做了同样的事（开发模式、打包版都覆盖到）。
tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);

type ParentPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
};

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!parentPort) throw new Error('Agent Host 必须由 Electron 启动');

// 这个文件只是引导壳：真正的 Host 在 host-main.ts，冷启动要加载一千多个模块文件（实测十几秒）。
// 壳先挂监听再报 starting，主进程从这一刻起才开始计时，模块加载不再算进启动超时。
const queued: unknown[] = [];
let attached = false;
parentPort.on('message', (event) => {
  if (!attached) queued.push(event.data);
});

parentPort.postMessage({ type: 'starting' });
parentPort.postMessage({ type: 'timing', label: 'shell' });

void import('./host-main.ts')
  .then((module) => {
    attached = true;
    module.attachHost(parentPort, queued);
  })
  .catch((error: unknown) => {
    parentPort.postMessage({ type: 'fatal', error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
