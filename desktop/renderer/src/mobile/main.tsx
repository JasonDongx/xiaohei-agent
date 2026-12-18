import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyFontStep, readFontStep } from './font-scale.ts';
import { MobileApp } from './MobileApp.tsx';
import './mobile.css';

const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 #root');

// 渲染之前先把这台手机选的字体大小生效，免得先闪一下标准字号再变。
applyFontStep(readFontStep());

createRoot(root).render(
  <StrictMode>
    <MobileApp />
  </StrictMode>,
);
