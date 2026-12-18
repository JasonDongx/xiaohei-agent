import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PinApp } from './PinApp.tsx';
import './pin.css';

const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 #root');

createRoot(root).render(
  <StrictMode>
    <PinApp />
  </StrictMode>,
);
