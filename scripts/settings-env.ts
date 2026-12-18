// 命令行入口（agent / ping / desktop:web）没有设置页：读应用里填的模型设置（<userData>/model-settings.json），
// 生成和桌面端推给 Agent Host 的同一套环境变量（网关地址、Key、模型、上限、思考强度……）。
// 应用里没填的项由代码里的默认地址或 shell 里已有的环境变量兜底，不用再配 .env。
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadModelSettings } from '../desktop/model-settings.ts';

/** Electron 的 userData 目录，和 app.getPath('userData') 一致（应用名是「小黑」）。 */
export function userDataDir(): string {
  if (process.platform === 'darwin') return path.join(homedir(), 'Library', 'Application Support', '小黑');
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(homedir(), 'AppData', 'Roaming'), '小黑');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), '小黑');
}

/** 把应用里的模型设置写进 process.env；没有设置文件（或还是旧格式）时什么都不做。 */
export async function loadSettingsEnv(): Promise<void> {
  const file = path.join(userDataDir(), 'model-settings.json');
  let version: unknown;
  try {
    version = (JSON.parse(await readFile(file, 'utf8')) as { version?: unknown }).version;
  } catch {
    return;
  }
  // 旧版设置里是密文 Key，只有 Electron 的 safeStorage 解得开：命令行不碰它，免得迁移时把 key 弄丢。
  if (typeof version !== 'number' || version < 2) return;
  const settings = await loadModelSettings({ file, fallbackEnv: process.env, packaged: false });
  for (const [key, value] of Object.entries(settings.hostEnv())) {
    if (value) process.env[key] = value;
  }
}
