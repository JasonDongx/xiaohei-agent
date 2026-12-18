import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  build: {
    outDir: path.resolve(root, '../../dist/renderer'),
    emptyOutDir: true,
    target: 'chrome136',
    rolldownOptions: {
      input: {
        main: path.resolve(root, 'index.html'),
        // 划词工具栏：独立入口，不加载主界面的代码。
        selection: path.resolve(root, 'selection.html'),
        // 手机远程页面：独立入口，只带它用得上的代码，手机经中继访问时包越小越好。
        mobile: path.resolve(root, 'mobile.html'),
        // 截图浮层和贴图：各自独立入口，透明窗口里只加载自己那点代码。
        capture: path.resolve(root, 'capture.html'),
        pin: path.resolve(root, 'pin.html'),
        // 启动失败页：Host 没起来时主进程加载它，纯 DOM，不带主界面那堆代码。
        startup: path.resolve(root, 'startup.html'),
      },
    },
  },
});
