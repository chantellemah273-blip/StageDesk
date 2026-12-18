import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import App from './App';
import { BackendProvider } from './context/BackendContext';
import { workBackendAdapter } from './adapters';
import { installPinchZoomBlock } from './utils/preventPinchZoom';

installPinchZoomBlock();
import './styles/global.css';
import './styles/components.css';
import './styles/desktopWorkbench.css';
import './styles/desktopStudioV3.css';
import './styles/mobileStudio.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BackendProvider adapter={workBackendAdapter}>
      <HashRouter>
        <App />
      </HashRouter>
    </BackendProvider>
  </StrictMode>,
);

// Actively unregister legacy service workers so iPadOS standalone PWAs never
// get trapped by stale SW caches or redirect interception.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((reg) => { void reg.unregister(); });
    }).catch(() => undefined);
  });
}
