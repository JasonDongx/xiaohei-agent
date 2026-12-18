import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { showScrollbarsWhileScrolling } from './scroll-visibility.ts';
import './styles.css';

window.xiaoheiDesktop?.markStartup('script');

const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 #root');

// 整个窗口只装一次，不跟着组件挂载卸载。
showScrollbarsWhileScrolling();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
