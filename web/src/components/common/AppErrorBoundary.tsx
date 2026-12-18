import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AppErrorBoundary] Unhandled render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: '#0d0f14',
          color: '#f3f4f6',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <div
          style={{
            maxWidth: 460,
            width: '100%',
            padding: 24,
            borderRadius: 16,
            background: '#161922',
            border: '1px solid rgba(255,255,255,0.1)',
            display: 'grid',
            gap: 12,
          }}
        >
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>界面渲染遇到异常</h1>
          <p style={{ margin: 0, fontSize: 13, color: '#9ca3af', lineHeight: 1.6 }}>
            已拦截错误，避免整个页面白屏/黑屏。你的任务仍在本地后台运行，不会丢失。
          </p>
          <pre
            style={{
              margin: 0,
              padding: 10,
              borderRadius: 8,
              background: '#0d0f14',
              color: '#fca5a5',
              fontSize: 12,
              overflow: 'auto',
              maxHeight: 120,
              whiteSpace: 'pre-wrap',
            }}
          >
            {this.state.error.message || '未知渲染错误'}
          </pre>
          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              style={{
                padding: '8px 14px',
                borderRadius: 10,
                border: '1px solid rgba(255,255,255,0.14)',
                background: 'rgba(255,255,255,0.08)',
                color: '#f3f4f6',
                cursor: 'pointer',
              }}
            >
              尝试恢复
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '8px 14px',
                borderRadius: 10,
                border: 'none',
                background: '#e5e7eb',
                color: '#111827',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              刷新页面
            </button>
          </div>
        </div>
      </main>
    );
  }
}
