import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SelectionApp } from './SelectionApp.tsx';
import './selection.css';

const root = document.getElementById('root');
if (!root) throw new Error('页面缺少 #root');

createRoot(root).render(
  <StrictMode>
    <SelectionApp />
  </StrictMode>,
);
