// npm run desktop:pack 的入口：按当前系统选 mac 或 Windows 的打包脚本。
// 在 Windows 上打 win 版；其他平台走 macOS 的 .app 打包。
if (process.platform === 'win32') await import('./pack-win.ts');
else await import('./pack-mac.ts');
