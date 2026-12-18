// OCR 服务：主进程这一侧。
//
// 首选 PP-OCR（@repeato/ocr），跑在 utilityProcess 里，不卡主进程；它起不来时回退系统自带的
// Windows.Media.Ocr（零依赖，但小字和灰字错得多）。实测：PP-OCR 中英混排基本全对，系统 OCR 会把
// 「黑」认成「巽」、「Hello」认成「HeIIo」，所以默认只用它兜底。
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { utilityProcess, type UtilityProcess } from 'electron';
import type { CaptureOcrEngine } from '../src/desktop/protocol.ts';

export type OcrLine = { text: string; score: number };

/** 一块要识别的图：原始像素给 PP-OCR（省掉一次 PNG 编解码），PNG 给系统 OCR（它只认文件）。 */
export type OcrInput = { raw: Buffer; width: number; height: number; png: Buffer };

export type OcrResult = {
  engine: 'paddle' | 'windows';
  text: string;
  lines: OcrLine[];
  /** 识别花了多久（毫秒）。 */
  ms: number;
};

export type OcrService = {
  recognize(input: OcrInput, engine: CaptureOcrEngine): Promise<OcrResult>;
  /** 现在知道能用哪个引擎：PP-OCR 挂了就是系统 OCR；都没试过是 paddle（乐观），都挂了是 none。 */
  available(): 'paddle' | 'windows' | 'none';
  dispose(): void;
};

const PADDLE_TIMEOUT_MS = 30_000;
const WINDOWS_TIMEOUT_MS = 20_000;

/**
 * 系统 OCR 的一次性脚本。故意只写 ASCII：Windows PowerShell 5.1 按本地代码页读没有 BOM 的脚本。
 * 输出最后一行是 JSON：{ ok: true, lines: [...] } 或 { ok: false, error }。
 */
const WINDOWS_OCR_SCRIPT = `param([string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]
function Await($op, $type) {
  $m = $asTaskGeneric.MakeGenericMethod($type)
  $t = $m.Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  $t.Result
}
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  [Console]::Out.WriteLine('{"ok":false,"error":"系统里没有可用的 OCR 语言包"}')
  exit 1
}
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = New-Object System.Collections.ArrayList
foreach ($line in $result.Lines) { [void]$lines.Add([string]$line.Text) }
[Console]::Out.WriteLine((@{ ok = $true; lines = $lines } | ConvertTo-Json -Compress))
`;

type Pending = {
  resolve: (lines: OcrLine[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function createOcrService(options: { hostEntry: string; cwd: string; dir: string }): OcrService {
  let child: UtilityProcess | undefined;
  let nextId = 1;
  let paddleBroken = false;
  let windowsBroken = false;
  let scriptFile: Promise<string> | undefined;
  const pending = new Map<number, Pending>();

  function ensureChild(): UtilityProcess {
    if (child) return child;
    const forked = utilityProcess.fork(options.hostEntry, [], { cwd: options.cwd, serviceName: 'xiaohei-ocr' });
    forked.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const payload = message as { id?: unknown; ok?: unknown; lines?: unknown; error?: unknown };
      if (typeof payload.id !== 'number') return;
      const entry = pending.get(payload.id);
      if (!entry) return;
      pending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.ok) entry.resolve(readLines(payload.lines));
      else entry.reject(new Error(typeof payload.error === 'string' ? payload.error : 'OCR 识别失败'));
    });
    forked.on('exit', () => {
      if (child === forked) child = undefined;
      rejectAll(new Error('OCR 服务退出了'));
    });
    child = forked;
    return forked;
  }

  function rejectAll(error: Error): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function runPaddle(input: OcrInput): Promise<OcrLine[]> {
    return new Promise((resolve, reject) => {
      let forked: UtilityProcess;
      try {
        forked = ensureChild();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('OCR 识别超时'));
      }, PADDLE_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      forked.postMessage({ id, data: new Uint8Array(input.raw), width: input.width, height: input.height });
    });
  }

  function ensureScript(): Promise<string> {
    scriptFile ??= (async () => {
      await mkdir(options.dir, { recursive: true });
      const file = path.join(options.dir, 'xiaohei-windows-ocr.ps1');
      await writeFile(file, WINDOWS_OCR_SCRIPT, 'utf8');
      return file;
    })();
    return scriptFile;
  }

  async function runWindows(input: OcrInput): Promise<OcrLine[]> {
    const script = await ensureScript();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'xiaohei-ocr-'));
    const file = path.join(dir, 'shot.png');
    try {
      await writeFile(file, input.png);
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', file],
          { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: WINDOWS_TIMEOUT_MS },
          (error, out, err) => {
            if (error) reject(new Error(String(err || error.message).trim() || '系统 OCR 调用失败'));
            else resolve(out);
          },
        );
      });
      const line = stdout
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean)
        .at(-1);
      if (!line) throw new Error('系统 OCR 没有返回结果');
      const payload = JSON.parse(line) as { ok?: boolean; lines?: unknown; error?: unknown };
      if (!payload.ok) throw new Error(typeof payload.error === 'string' ? payload.error : '系统 OCR 识别失败');
      return readLines(payload.lines);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function recognize(input: OcrInput, engine: CaptureOcrEngine): Promise<OcrResult> {
    const started = Date.now();
    if (engine !== 'windows' && !paddleBroken) {
      try {
        return finish('paddle', await runPaddle(input), started);
      } catch (error) {
        // 记住它挂了：否则每次都先白等一次超时。明确选了 paddle 就不悄悄换引擎。
        paddleBroken = true;
        if (engine === 'paddle') throw error;
      }
    }
    if (process.platform !== 'win32') throw new Error('这台电脑上没有可用的 OCR 引擎');
    if (windowsBroken) throw new Error('系统 OCR 不可用');
    const lines = await runWindows(input);
    return finish('windows', lines, started);
  }

  return {
    recognize,
    available() {
      if (!paddleBroken) return 'paddle';
      if (process.platform === 'win32' && !windowsBroken) return 'windows';
      return 'none';
    },
    dispose() {
      rejectAll(new Error('应用正在退出'));
      child?.kill();
      child = undefined;
    },
  };
}

function finish(engine: OcrResult['engine'], lines: OcrLine[], started: number): OcrResult {
  // 系统 OCR 会在每个中文字之间插空格，读起来像被拆散了；只在两个中文字之间把空格去掉。
  const cleaned =
    engine === 'windows' ? lines.map((line) => ({ ...line, text: tidyCjkSpaces(line.text) })) : lines;
  return {
    engine,
    lines: cleaned,
    text: cleaned
      .map((line) => line.text.trim())
      .filter(Boolean)
      .join('\n'),
    ms: Date.now() - started,
  };
}

function tidyCjkSpaces(text: string): string {
  // 中日韩统一表意文字（含扩展 A）和兼容表意文字。
  const cjk = '\\u3400-\\u9fff\\uf900-\\ufaff';
  return text.replace(new RegExp(`([${cjk}])[ \\t]+(?=[${cjk}])`, 'g'), '$1');
}

function readLines(value: unknown): OcrLine[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const lines: OcrLine[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      lines.push({ text: item, score: 0 });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const line = item as Record<string, unknown>;
    lines.push({ text: String(line.text ?? ''), score: Number(line.score ?? 0) });
  }
  return lines;
}
