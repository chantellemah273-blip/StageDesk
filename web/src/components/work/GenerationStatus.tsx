import { GENERATION_PHASE_LABELS, useGenerationStatus } from '../../hooks/useGenerationStatus';
import './generationStatus.css';

export function GenerationStatus({
  busy = false,
  variant = 'pill',
}: {
  busy?: boolean;
  variant?: 'pill' | 'footer';
}) {
  const { supported, device, active, offline } = useGenerationStatus(busy);
  if (!supported) return null;

  const current = active[0];
  const gpuShortName = device
    ? device.name.replace('NVIDIA GeForce ', '').replace(' Laptop GPU', '')
    : null;
  const vramCompact =
    device && device.memory_total_mb > 0
      ? variant === 'footer'
        ? `${(device.memory_used_mb / 1024).toFixed(1)} / ${(device.memory_total_mb / 1024).toFixed(0)} GB`
        : `${(device.memory_used_mb / 1024).toFixed(1)}/${(device.memory_total_mb / 1024).toFixed(0)}G`
      : null;

  const text = offline
    ? '本地服务连接中断'
    : current
      ? `${current.model_name || '本地模型'} · ${GENERATION_PHASE_LABELS[current.phase] || '正在生成'}${current.total && current.step ? ` ${current.step}/${current.total}` : ''}`
      : busy
        ? '任务已排队，等待 GPU'
        : gpuShortName
          ? `${gpuShortName} · 就绪`
          : '正在确认本地设备…';

  return (
    <div
      className={`generation-status generation-status--${variant}${offline ? ' is-offline' : ''}${current || busy ? ' is-busy' : ''}`}
      role="status"
      data-testid="generation-status"
    >
      <span className="generation-status__dot" />
      <span className="generation-status__text">{text}</span>
      {current && device && (
        <small className="generation-status__metric">
          {device.utilization}%{vramCompact ? ` · ${vramCompact}` : ''}
        </small>
      )}
      {!current && !offline && vramCompact && (
        <small className="generation-status__metric generation-status__metric--idle">
          {variant === 'footer' ? vramCompact : `显存 ${vramCompact}`}
        </small>
      )}
    </div>
  );
}
