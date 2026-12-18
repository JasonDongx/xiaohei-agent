// 输入框里粘贴 / 选择的图片：拿到文件，压到合适大小，再转成发给 Host 的 base64。
// 压缩放在浏览器这边做：原图动辄几 MB，直接发过去既慢又容易被网关拒。
import type { ImageAttachment } from '../../../src/desktop/protocol.ts';

/** 长边上限。接口对更大的图会自己缩，先缩好省带宽也省 token。 */
const MAX_EDGE = 1568;
/** 压缩后的目标体积，超了就降质量再试。 */
const TARGET_BYTES = 1_500_000;
/** 压一张图时可以改的两处：长边和体积上限。不给就用桌面那套默认值。 */
export type PrepareOptions = {
  maxEdge?: number;
  targetBytes?: number;
};
/**
 * 手机上传用的目标：手机经过中继往电脑传图，一兆要好几秒，压缩这一步自己也慢。
 * 1280 长边看截图和照片的细节够用，体积不到桌面的一半，传起来快得多。
 */
export const PHONE_IMAGE: PrepareOptions = { maxEdge: 1280, targetBytes: 900_000 };
/** 一次最多贴几张。和 Host 那边的限制保持一致。 */
export const MAX_IMAGES = 6;
/**
 * 能原样发过去的格式（Host 只认这几种）。
 * 其它的一律先解出来再转码：手机相册给的 HEIC / HEIF、Windows 的 BMP、某些文件选择器给出的空类型，
 * 只要浏览器解得出，就不该拦在门外。
 */
const PASSTHROUGH = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** 输入框里还没发出去的一张图。url 只用于预览。 */
export type PendingImage = {
  id: string;
  mimeType: string;
  /** base64，不带 data: 前缀。 */
  data: string;
  /** 预览用的 blob URL，移除或发送后要 revoke。 */
  url: string;
  name?: string;
};

type Decoded = {
  /** 能画到 canvas 上的东西：优先用 createImageBitmap 的位图，不支持时退回 <img>。 */
  source: CanvasImageSource;
  width: number;
  height: number;
  /** 原图的 MIME：决定转码时要不要保透明。 */
  mimeType: string;
  /** 用完了释放（位图 close、blob URL revoke）。 */
  release(): void;
};

/** 从粘贴事件里挑出图片文件。截图是 image/png，复制的网图可能是别的格式。 */
export function imageFilesFrom(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const usable = (file: File) => file.type.startsWith('image/') || file.type === '';
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file && usable(file)) files.push(file);
  }
  // 有些来源只填 files 不填 items。
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      if (usable(file)) files.push(file);
    }
  }
  return files;
}

/**
 * 把一个图片文件压成能发出去的样子。
 *
 * 格式不按 MIME 白名单拦：先解码，解得出就能发。所以 HEIC（浏览器能解时）、BMP、类型为空的图都有救；
 * 解不出的（真不是图片、或这台浏览器不支持那个格式）给一句人话。
 * 尺寸和体积本来就合格的图原样发（GIF 保住动画，透明 PNG 不掉质量），其余转码：
 * 带透明的先试 PNG，太大再换 JPEG（白底），保证能过 Host 的体积限制。
 */
export async function prepareImage(file: File, options: PrepareOptions = {}): Promise<PendingImage> {
  const maxEdge = options.maxEdge ?? MAX_EDGE;
  const targetBytes = options.targetBytes ?? TARGET_BYTES;
  const decoded = await decode(file);
  try {
    const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    if (scale === 1 && file.size <= targetBytes && PASSTHROUGH.includes(file.type)) {
      const data = await toBase64(file);
      return { id: newId(), mimeType: file.type, data, url: URL.createObjectURL(file), name: file.name };
    }
    const blob = await encode(decoded.source, width, height, keepAlpha(decoded.mimeType), targetBytes);
    const data = await toBase64(blob);
    return { id: newId(), mimeType: blob.type, data, url: URL.createObjectURL(blob), name: file.name };
  } finally {
    decoded.release();
  }
}

/**
 * 把文件解成能画到 canvas 上的位图。
 * createImageBitmap 快、不进 DOM，先试它；它不存在（老 WebView / 老 Safari）或解不开时，用 <img> 再试一次：
 * <img> 能显示的格式，canvas 就画得出来。
 */
async function decode(file: File): Promise<Decoded> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return { source: bitmap, width: bitmap.width, height: bitmap.height, mimeType: file.type, release: () => bitmap.close() };
      }
      bitmap.close();
    } catch {
      // 交给 <img> 再试。
    }
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw decodeError(file);
  }
  if (!image.naturalWidth || !image.naturalHeight) {
    URL.revokeObjectURL(url);
    throw decodeError(file);
  }
  return {
    source: image,
    width: image.naturalWidth,
    height: image.naturalHeight,
    mimeType: file.type,
    release: () => URL.revokeObjectURL(url),
  };
}

/**
 * 解不开时给一句话。HEIC / HEIF 是手机相册的常客，能不能解全看这台设备的解码器，
 * 说「打不开」会让人以为图坏了，不如直接说清楚换什么格式。
 */
function decodeError(file: File): Error {
  const heic = /hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name);
  return heic
    ? new Error('这张是 HEIC 格式，这台设备解不开，先在相册里存成 JPEG 再发')
    : new Error('这张图打不开，换一张试试');
}

/** 这些格式可能有透明区域，转码时优先保透明。 */
function keepAlpha(mimeType: string): boolean {
  return mimeType === 'image/png' || mimeType === 'image/webp';
}

/** 画到 canvas 再导出：带透明的先试 PNG，体积合格就用；其余用 JPEG，按质量依次降。 */
async function encode(source: CanvasImageSource, width: number, height: number, alpha: boolean, targetBytes: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('画布不可用，没法处理这张图');
  context.drawImage(source, 0, 0, width, height);
  if (!alpha) return asJpeg(canvas, context, targetBytes);
  const png = await toBlob(canvas, 'image/png');
  if (png.size <= targetBytes) return png;
  // PNG 太大：为了能发出去，放弃透明转 JPEG（透明处铺白底）。
  return asJpeg(canvas, context, targetBytes);
}

/** 导出 JPEG：透明的地方先铺白底（否则会变黑），体积超标就逐级降质量。 */
async function asJpeg(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, targetBytes: number): Promise<Blob> {
  context.save();
  // 白底画在已有内容后面：只填透明的地方，不盖住图本身。
  context.globalCompositeOperation = 'destination-over';
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.restore();
  let blob = await toBlob(canvas, 'image/jpeg', 0.92);
  for (const quality of [0.85, 0.7, 0.55]) {
    if (blob.size <= targetBytes) break;
    blob = await toBlob(canvas, 'image/jpeg', quality);
  }
  return blob;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片编码失败'))), type, quality);
  });
}

async function toBase64(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  // btoa 一次最多处理几万字节，分块拼起来，直接展开大数组会爆栈。
  let binary = '';
  const CHUNK = 0x8000;
  for (let index = 0; index < buffer.length; index += CHUNK) {
    binary += String.fromCharCode(...buffer.subarray(index, index + CHUNK));
  }
  return btoa(binary);
}

function newId(): string {
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 发给 Host 的格式，去掉只用于预览的字段。 */
export function toAttachment(image: PendingImage): ImageAttachment {
  return { data: image.data, mimeType: image.mimeType, ...(image.name ? { name: image.name } : {}) };
}

/** 排队的图放回输入框：原文件已经没了，预览用 data URL（对它 revokeObjectURL 是空操作）。 */
export function fromAttachment(image: ImageAttachment): PendingImage {
  return {
    id: newId(),
    mimeType: image.mimeType,
    data: image.data,
    url: `data:${image.mimeType};base64,${image.data}`,
    ...(image.name ? { name: image.name } : {}),
  };
}

/** 主进程推过来的图（base64）还原成 File，好走和粘贴一样的压缩流程。 */
export function fileFromAttachment(image: ImageAttachment): File {
  const binary = atob(image.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], image.name ?? 'screenshot.png', { type: image.mimeType });
}
