import { requestAccess } from './access';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AppStateProvider } from './state';
import './tokens.css';
import './app.css';

void requestAccess().then(connected => {
if (!connected) return;
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppStateProvider><App /></AppStateProvider>
  </StrictMode>,
);
});
