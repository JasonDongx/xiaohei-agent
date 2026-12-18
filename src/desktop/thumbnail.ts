/**
 * 对话里图片的缩略图：手机上显示小方块，点开才取原图。
 * 缩图靠 Electron 的 nativeImage，它只在主进程里能用，所以 Host 把图片交给主进程缩（见 desktop/main.ts）。
 * 没有主进程可问的场合（npm run desktop:web）没有缩图器，直接发原图，只是不省流量。
 */

/** 缩略图的长边像素。手机上一行放两三张，480 够清楚。 */
export const THUMBNAIL_EDGE = 480;
/** 缩略图 JPEG 质量（不透明的图用）。 */
export const THUMBNAIL_QUALITY = 75;
/** 小于这个的原图不缩：本来就小，来回跨进程一趟不值得。 */
export const THUMBNAIL_SKIP_BYTES = 24 * 1024;

/**
 * 缩好的缩略图和它的格式：不透明的图用 JPEG（小得多），带透明的图用 PNG（JPEG 会把透明区域变成黑色，
 * macOS 的窗口截图四周常有透明的阴影）。
 */
export type Thumbnail = { data: Buffer; mimeType: 'image/jpeg' | 'image/png' };

/** 图本来就小、解不开、或超时，返回 null，调用方改发原图。不会抛错。 */
export type Thumbnailer = (image: Buffer) => Promise<Thumbnail | null>;
