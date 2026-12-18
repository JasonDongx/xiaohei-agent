#!/usr/bin/env python3
"""
从一张正方形原画出小黑的全部 logo 文件。

用法：python3 scripts/make-logo.py <原图.png>

原画已经按头像构好图：以头为中心，两只耳朵完整、离上沿留白，身体到下沿。
这里只缩放和加圆角，不裁切，免得切到耳朵尖。

产出：
  public/logo.png                                 原图（缩放到 1024）存档
  public/logo-ui.png                              1024，圆角 208，界面里的头像 / 侧栏 / 空会话
  public/logo-app.png                             1024 透明画布，820 的 macOS 圆角图标居中（打包成 icns）
  desktop/renderer/src/selection/logo-128.png     128，划词浮窗
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SIZE = 1024

# 和之前的 logo 保持一致：界面版圆角 208 / 1024；app 图标 820 居中、圆角 180。
UI_RADIUS = 208
APP_ICON = 820
APP_RADIUS = 180
APP_INSET = (SIZE - APP_ICON) // 2


def rounded(image: Image.Image, radius: int) -> Image.Image:
    """给方图加透明圆角。遮罩按 4 倍画再缩回来，边缘平滑。"""
    scale = 4
    w, h = image.size
    mask = Image.new('L', (w * scale, h * scale), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w * scale - 1, h * scale - 1), radius * scale, fill=255)
    mask = mask.resize((w, h), Image.LANCZOS)
    out = image.convert('RGBA')
    out.putalpha(mask)
    return out


def main(source: str) -> None:
    src = Image.open(source).convert('RGB')
    if src.width != src.height:
        raise SystemExit(f'原图要是正方形，现在是 {src.size}')
    if src.size != (SIZE, SIZE):
        src = src.resize((SIZE, SIZE), Image.LANCZOS)

    src.save(ROOT / 'public' / 'logo.png')

    ui = rounded(src, UI_RADIUS)
    ui.save(ROOT / 'public' / 'logo-ui.png')
    ui.resize((128, 128), Image.LANCZOS).save(ROOT / 'desktop' / 'renderer' / 'src' / 'selection' / 'logo-128.png')

    app = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    app.paste(rounded(src.resize((APP_ICON, APP_ICON), Image.LANCZOS), APP_RADIUS), (APP_INSET, APP_INSET))
    app.save(ROOT / 'public' / 'logo-app.png')

    print('已写 logo.png / logo-ui.png / logo-app.png / logo-128.png')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(sys.argv[1])
