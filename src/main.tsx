import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/style.css';
import './features/workflows/workflows.css';
import './features/shell/v2/v2.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>
);
