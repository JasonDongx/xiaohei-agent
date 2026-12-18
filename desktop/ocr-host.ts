// 跑在 utilityProcess 里：PP-OCR（ONNX Runtime）推理，不占主进程。
//
// 只认两种消息：{ id, data, width, height } 进来，{ id, ok, lines } 或 { id, ok: false, error } 出去。
// 模型是 @repeato/ocr 自带的 PP-OCRv4（检测 + 方向 + 识别，16MB），全程离线。

type OcrEngine = {
  detect(input: { data: Uint8Array; width: number; height: number }): Promise<{
    texts?: { text?: string; score?: number }[];
  }>;
};

type OcrRequest = { id: number; data: Uint8Array; width: number; height: number };

type ParentPort = {
  on(event: 'message', listener: (event: { data: OcrRequest }) => void): void;
  postMessage(message: unknown): void;
};

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!parentPort) throw new Error('OCR 服务必须由 Electron 启动');

let engine: Promise<OcrEngine> | undefined;

async function load(): Promise<OcrEngine> {
  const module = (await import('@repeato/ocr')) as { default?: { create(): Promise<OcrEngine> } };
  const factory = module.default;
  if (!factory) throw new Error('OCR 模块没有默认导出');
  return await factory.create();
}

parentPort.on('message', (event) => {
  void handle(event.data);
});

async function handle(request: OcrRequest): Promise<void> {
  try {
    engine ??= load();
    const ocr = await engine;
    const result = await ocr.detect({ data: request.data, width: request.width, height: request.height });
    const lines = (result.texts ?? []).map((item) => ({
      text: String(item.text ?? ''),
      score: Number(item.score ?? 0),
    }));
    parentPort!.postMessage({ id: request.id, ok: true, lines });
  } catch (error) {
    // 下次重新加载：可能是第一次加载模型失败，不留着一个坏掉的实例。
    engine = undefined;
    parentPort!.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
