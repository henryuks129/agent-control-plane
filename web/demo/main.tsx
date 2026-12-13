import { resolvedTheme } from '../src/theme';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/App';
import { AppStateProvider } from '../src/state';
import '../src/tokens.css';
import '../src/app.css';
import './demo.css';
import type { api as LiveApi } from '../src/api';
import { api } from '../../src/app/demo';
// Keep the public adapter compatible when the real app adds a capability.
const compatible: typeof LiveApi = api;
void compatible;
document.documentElement.dataset.theme = resolvedTheme();
if (location.protocol !== 'about:' && !location.hash) history.replaceState(null, '', '#/threads/sample-thread');
createRoot(document.getElementById('root')!).render(<StrictMode><AppStateProvider><App /></AppStateProvider></StrictMode>);
