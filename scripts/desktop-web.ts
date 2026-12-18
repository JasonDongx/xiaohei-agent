import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDesktopServer } from '../src/desktop/server.ts';
import { loadSettingsEnv } from './settings-env.ts';
import { trustSystemCA } from './system-ca.ts';

trustSystemCA();
await loadSettingsEnv();

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await startDesktopServer({
  host: '127.0.0.1',
  port: Number(process.env.PORT ?? 8790),
  dataDir: path.join(root, 'data', 'desktop-dev'),
  webRoot: path.join(root, 'dist', 'renderer'),
});

console.log(`小黑桌面页面预览：http://127.0.0.1:${server.port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.close().finally(() => process.exit(0));
  });
}
