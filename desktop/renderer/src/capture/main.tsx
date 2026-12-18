import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CaptureApp } from './CaptureApp.tsx';
import './capture.css';

const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 #root');

createRoot(root).render(
  <StrictMode>
    <CaptureApp />
  </StrictMode>,
);
