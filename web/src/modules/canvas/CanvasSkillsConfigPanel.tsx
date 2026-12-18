
import { useState } from 'react';
import type { CanvasAgentExecutor, DirectorConfig, DirectorConfigPatch } from './canvasAgentExecutor';

export function CanvasSkillsConfigPanel({ api, config, onConfig }: { api: CanvasAgentExecutor; config: DirectorConfig; onConfig: (patch: DirectorConfigPatch) => Promise<void> }) {
  const [key, setKey] = useState('');
  const [url, setUrl] = useState(config.base_url);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  async function run(task: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await task(); } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="director-connection-fields">
    <h3>模型连接</h3>
    <label>API Key<input type="password" autoComplete="new-password" spellCheck={false} placeholder={config.api_key_masked || '输入 DeepSeek API Key'}
      value={key} onChange={event => setKey(event.target.value)} /></label>
    <label>Base URL<input type="url" value={url} onChange={event => setUrl(event.target.value)} /></label>
    <div className="director-row">
      <button type="button" disabled={busy || !url.trim()} onClick={() => void run(async () => {
        await onConfig({ base_url: url.trim(), ...(key.trim() ? { api_key: key.trim() } : {}) });
        setKey(''); setMessage('连接配置已保存');
      })}>保存连接</button>
      <button type="button" disabled={busy || key.trim() !== '' || url.trim() !== config.base_url} onClick={() => void run(async () => {
        setMessage(await api.test({ model: config.model, reasoning_effort: config.reasoning_effort }));
      })}>测试连接</button>
    </div>
    <label className="director-check-row"><input type="checkbox" disabled={busy}
      checked={config.vision_auto_caption} onChange={event => { const enabled = event.target.checked; void run(() => onConfig({ vision_auto_caption: enabled })); }} />上传图自动视觉注释</label>
    {message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
  </section>;
}
