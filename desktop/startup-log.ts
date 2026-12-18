import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * 启动计时：把冷启动每一段花了多久记进 userData/logs/startup.log，排查「首次打开慢」用。
 * 写不进去（目录建不了、没权限）就不记，绝不挡启动。
 */
let logFile: string | undefined;
/** 日志路径还没定（app ready 之前）时先攒着，定下来一次补写。 */
const buffered: string[] = [];

function stamp(label: string): string {
  return `${new Date().toISOString()} +${Math.round(performance.now())}ms ${label}`;
}

/** 记一个时间点：+毫秒 是距主进程启动过了多久。 */
export function markStartup(label: string): void {
  const line = stamp(label);
  console.log(`[startup] ${line}`);
  if (logFile) write(logFile, line);
  else buffered.push(line);
}

/** 定下日志文件并补写攒下的时间点；每次启动先写一行分隔，方便按次看。 */
export function openStartupLog(file: string, header: string): void {
  logFile = file;
  write(file, `--- ${header} ---`);
  for (const line of buffered.splice(0)) write(file, line);
}

function write(file: string, line: string): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${line}\n`);
  } catch {
    // 记不了就算了：日志只用来排查启动慢，不能因为它起不来。
  }
}
