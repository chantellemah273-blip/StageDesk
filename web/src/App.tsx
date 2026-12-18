import { Fragment } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppErrorBoundary } from './components/common/AppErrorBoundary';
import { ToastProvider } from './context/ToastContext';
import { ACTIVE_PLUGINS } from './modules/registry';

export default function App() {
  return (
    <AppErrorBoundary>
      <ToastProvider>
        <Routes>
          {ACTIVE_PLUGINS.map((plugin) => (
            <Fragment key={plugin.id}>{plugin.renderRoutes()}</Fragment>
          ))}
          <Route path="*" element={<Navigate to="/work" replace />} />
        </Routes>
      </ToastProvider>
    </AppErrorBoundary>
  );
}
