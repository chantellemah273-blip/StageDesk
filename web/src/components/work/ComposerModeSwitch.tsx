export type ComposerMode = 'manual' | 'agent';

export function ComposerModeSwitch({
  value,
  onChange,
}: {
  value: ComposerMode;
  onChange: (mode: ComposerMode) => void;
}) {
  return (
    <div className="composer-mode" data-testid="composer-mode-switch" role="group" aria-label="Composer 模式">
      <button
        type="button"
        className={`composer-mode__item${value === 'manual' ? ' is-selected' : ''}`}
        aria-pressed={value === 'manual'}
        data-testid="mode-manual"
        onClick={() => onChange('manual')}
      >
        创作
      </button>
      <button
        type="button"
        className={`composer-mode__item${value === 'agent' ? ' is-selected' : ''}`}
        aria-pressed={value === 'agent'}
        data-testid="mode-agent"
        onClick={() => onChange('agent')}
      >
        Agent
      </button>
    </div>
  );
}
