// UI Automation 小助手：一个常驻的 PowerShell 进程，只读地问系统的无障碍树。
//
// 截图要像飞书那样自动框出窗口里的一块，只靠窗口矩形不够，得问控件树。
//
// 实测结论（Windows 11，浮层是盖在最上面的全屏窗口）：
//   · 浮层在的时候，按点查（FromPoint）只会看到浮层自己；
//   · 按句柄逐层下降（FromHandle + 只走包含这一点的子元素）也一样——从 Chrome 的句柄走下去，拿回来的还是浮层的元素；
//   · 但「按句柄把整棵控件树枚举出来」是好的：浮层在不在都拿得到，而且不会混进浮层的元素。
// 所以做法是：浮层出现之前，先把窗口的控件树整棵快照下来（Chrome 约 270～480 个元素、0.5～1 秒），
// 之后鼠标停在哪，都只在内存里的快照里找包含这一点的控件，截图过程中不再问系统。
// 只读：不移动、不点击任何东西。
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type UiaNode = {
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
  type: string;
  pid: number;
  /** 在控件树里的深度，根窗口是 0。 */
  depth: number;
};

export type UiaExcludeRect = { x: number; y: number; width: number; height: number };

export type UiaSnapshotOptions = {
  /** 自己的进程号：自己的窗口（截图浮层、贴图）不算进结果里。 */
  ownPid?: number;
  /** 自己浮层的矩形（物理像素）：和它一样大的元素跳过，防止把浮层当成控件。 */
  exclude?: UiaExcludeRect[];
  /** 最多取多少个元素，防止遇到控件树特别大的应用卡住。 */
  max?: number;
};

export type UiaHelper = {
  /** 把一个窗口的控件树整棵取回来（扁平数组）。拿不到时是空数组。 */
  snapshotWindow(hwnd: number, options?: UiaSnapshotOptions): Promise<UiaNode[]>;
  /** 现在在最前面的窗口（截图前记下来，截完还回去，免得跳回小黑）。 */
  foreground(): Promise<{ hwnd: number; pid: number } | undefined>;
  /** 把某个窗口拉回最前面。 */
  focus(hwnd: number): Promise<boolean>;
  /** 提前把助手进程拉起来：按下快捷键那一刻就不用等它启动。 */
  warmup(): void;
  dispose(): void;
};

/** 空闲多久就把进程关掉：截图不是常驻功能，别一直占着。 */
const IDLE_MS = 60_000;
/** 整棵控件树可能有好几百个元素，跨进程取要慢一些。 */
const SNAPSHOT_TIMEOUT_MS = 5_000;
/** 问一句前台窗口、还一下焦点，很快。 */
const REQUEST_TIMEOUT_MS = 2_000;

/**
 * 助手脚本。**只写 ASCII**：Windows PowerShell 5.1 读没有 BOM 的脚本按本地代码页解码，
 * 里面混了中文注释会被读成乱码，乱码会把后面的代码吞掉（实测：变量变成 null、整棵树取不回来）。
 * 脚本和主进程用一行一个 JSON 说话。
 */
const HELPER_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class XhWin32 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$reader = [Console]::In
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = [int]$req.id
    if ($req.cmd -eq 'quit') { break }
    if ($req.cmd -eq 'foreground') {
      # Which window is in front right now: recorded before a capture, restored after.
      $front = [XhWin32]::GetForegroundWindow()
      $owner = [uint32]0
      [void][XhWin32]::GetWindowThreadProcessId($front, [ref]$owner)
      [Console]::Out.WriteLine((@{ id = $id; ok = $true; hwnd = [int64]$front; pid = [int]$owner } | ConvertTo-Json -Compress))
    } elseif ($req.cmd -eq 'focus') {
      # Hand the focus back to a window.
      $done = [XhWin32]::SetForegroundWindow([IntPtr][int64]$req.hwnd)
      [Console]::Out.WriteLine((@{ id = $id; ok = $true; focused = [bool]$done } | ConvertTo-Json -Compress))
    } elseif ($req.cmd -eq 'snapshot') {
      # Whole control tree of one window, flattened. Works with our overlay on screen.
      $nodes = New-Object System.Collections.ArrayList
      $info = @{ via = 'none'; count = 0; truncated = $false }
      $root = $null
      try { $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$req.hwnd) } catch { $root = $null }
      if ($null -eq $root) {
        $info.via = 'handle-null'
      } else {
        try {
          if ($null -ne $req.pid -and [int]$root.Current.ProcessId -eq [int]$req.pid) {
            $root = $null
            $info.via = 'handle-own-pid'
          } else {
            $info.via = 'handle'
            $info.pid = [int]$root.Current.ProcessId
            $info.name = [string]$root.Current.Name
          }
        } catch {
          $root = $null
          $info.via = 'handle-error'
        }
      }
      if ($null -ne $root) {
        $max = 1200
        if ($null -ne $req.max) { $max = [int]$req.max }
        $queue = New-Object System.Collections.Queue
        $queue.Enqueue(@{ el = $root; depth = 0 })
        while ($queue.Count -ne 0) {
          if ($nodes.Count -ge $max) { $info.truncated = $true; break }
          $item = $queue.Dequeue()
          $el = $item.el
          $depth = [int]$item.depth
          if ($depth -ne 0) {
            try {
              $r = $el.Current.BoundingRectangle
              $skip = $false
              if ($null -ne $req.pid) { $skip = [int]$el.Current.ProcessId -eq [int]$req.pid }
              if (-not $skip -and -not $r.IsEmpty) {
                foreach ($ex in $req.exclude) {
                  if ([Math]::Abs($r.X - [double]$ex.x) -le 8 -and [Math]::Abs($r.Y - [double]$ex.y) -le 8 -and [Math]::Abs($r.Width - [double]$ex.width) -le 8 -and [Math]::Abs($r.Height - [double]$ex.height) -le 8) {
                    $skip = $true
                  }
                }
              }
              if (-not $skip -and -not $r.IsEmpty) {
                [void]$nodes.Add(@{
                  x = [int]$r.X
                  y = [int]$r.Y
                  w = [int]$r.Width
                  h = [int]$r.Height
                  name = [string]$el.Current.Name
                  type = [string]$el.Current.ControlType.ProgrammaticName
                  pid = [int]$el.Current.ProcessId
                  depth = $depth
                })
              }
            } catch { }
          }
          if ($depth -ge 16) { continue }
          try { $child = $walker.GetFirstChild($el) } catch { $child = $null }
          while ($null -ne $child) {
            $queue.Enqueue(@{ el = $child; depth = $depth + 1 })
            try { $child = $walker.GetNextSibling($child) } catch { $child = $null }
          }
        }
        $info.count = $nodes.Count
      }
      [Console]::Out.WriteLine((@{ id = $id; ok = $true; nodes = $nodes; info = $info } | ConvertTo-Json -Compress -Depth 6))
    } else {
      [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = 'unknown cmd' } | ConvertTo-Json -Compress))
    }
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
`;

type Pending = { resolve: (payload: Record<string, unknown> | null) => void; timer: ReturnType<typeof setTimeout> };

/** Windows 以外的平台没有 UI Automation：调用方拿到 undefined，自动识别只到窗口级。 */
export function createUiaHelper(options: { dir: string }): UiaHelper | undefined {
  if (process.platform !== 'win32') return undefined;

  let child: ChildProcess | undefined;
  let spawning: Promise<ChildProcess> | undefined;
  let scriptFile: Promise<string> | undefined;
  let buffer = '';
  let nextId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, Pending>();

  function ensureScript(): Promise<string> {
    scriptFile ??= (async () => {
      await mkdir(options.dir, { recursive: true });
      const file = path.join(options.dir, 'xiaohei-uia-helper.ps1');
      await writeFile(file, HELPER_SCRIPT, 'utf8');
      return file;
    })();
    return scriptFile;
  }

  async function ensureChild(): Promise<ChildProcess> {
    if (child && child.exitCode === null && !child.killed) return child;
    // 并发调用（预热 + 第一次快照）只起一个进程。
    spawning ??= (async () => {
      const file = await ensureScript();
      const spawned = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', file],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      spawned.stdout?.setEncoding('utf8');
      spawned.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        drain();
      });
      spawned.on('exit', () => {
        if (child === spawned) child = undefined;
        failAll();
      });
      spawned.on('error', () => {
        if (child === spawned) child = undefined;
        failAll();
      });
      child = spawned;
      return spawned;
    })();
    try {
      return await spawning;
    } finally {
      spawning = undefined;
    }
  }

  function drain(): void {
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handleLine(line);
      index = buffer.indexOf('\n');
    }
  }

  function handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const payload = parsed as { id?: unknown; ok?: unknown };
    if (typeof payload.id !== 'number') return;
    const entry = pending.get(payload.id);
    if (!entry) return;
    pending.delete(payload.id);
    clearTimeout(entry.timer);
    entry.resolve(payload.ok ? (payload as Record<string, unknown>) : null);
  }

  function failAll(): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    pending.clear();
    buffer = '';
  }

  function touchIdle(): void {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      child?.kill();
      child = undefined;
    }, IDLE_MS);
  }

  /** 跟助手进程说一句、拿一行 JSON 回来；进程起不来或超时都算失败（null）。 */
  async function request(body: Record<string, unknown>, timeout: number): Promise<Record<string, unknown> | null> {
    let proc: ChildProcess;
    try {
      proc = await ensureChild();
    } catch {
      return null;
    }
    const id = nextId++;
    const payload = await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, timeout);
      pending.set(id, { resolve, timer });
      proc.stdin?.write(`${JSON.stringify({ id, ...body })}\n`, (error) => {
        if (!error) return;
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.resolve(null);
      });
    });
    touchIdle();
    return payload;
  }

  return {
    async snapshotWindow(hwnd, snapshotOptions) {
      const payload = await request(
        {
          cmd: 'snapshot',
          hwnd,
          // 不藏自己的窗口时不过滤 pid：小黑自己的控件也要能被框选。
          ...(snapshotOptions?.ownPid ? { pid: snapshotOptions.ownPid } : {}),
          exclude: snapshotOptions?.exclude ?? [],
          max: snapshotOptions?.max ?? 1200,
        },
        SNAPSHOT_TIMEOUT_MS,
      );
      return payload ? readNodes(payload.nodes) : [];
    },
    async foreground() {
      const payload = await request({ cmd: 'foreground' }, REQUEST_TIMEOUT_MS);
      const hwnd = Number(payload?.hwnd);
      const pid = Number(payload?.pid);
      if (!Number.isFinite(hwnd) || hwnd <= 0) return undefined;
      return { hwnd, pid: Number.isFinite(pid) ? pid : 0 };
    },
    async focus(hwnd) {
      const payload = await request({ cmd: 'focus', hwnd }, REQUEST_TIMEOUT_MS);
      return payload?.focused === true;
    },
    warmup() {
      void ensureChild()
        .then(() => touchIdle())
        .catch(() => undefined);
    },
    dispose() {
      clearTimeout(idleTimer);
      if (child && !child.killed) {
        child.stdin?.write(`${JSON.stringify({ id: 0, cmd: 'quit' })}\n`, () => undefined);
        child.kill();
      }
      child = undefined;
      failAll();
    },
  };
}

function readNodes(value: unknown): UiaNode[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const nodes: UiaNode[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const node = item as Record<string, unknown>;
    const x = Number(node.x);
    const y = Number(node.y);
    const width = Number(node.w);
    const height = Number(node.h);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) continue;
    nodes.push({
      x,
      y,
      width,
      height,
      name: typeof node.name === 'string' ? node.name : '',
      type: typeof node.type === 'string' ? node.type : '',
      pid: Number(node.pid) || 0,
      depth: Number(node.depth) || 0,
    });
  }
  return nodes;
}
