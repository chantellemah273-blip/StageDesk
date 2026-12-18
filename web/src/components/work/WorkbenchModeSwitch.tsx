import type { WorkbenchViewMode } from '../../utils/viewMode';

export function WorkbenchModeSwitch({
  mode,
  onChange,
}: {
  mode: WorkbenchViewMode;
  onChange: (next: WorkbenchViewMode) => void;
}) {
  return (
    <div
      className="workbench-mode-switch"
      role="radiogroup"
      aria-label="工作台模式"
      data-testid="workbench-mode-switch"
    >
      <button
        type="button"
        role="radio"
        aria-checked={mode === 'mobile'}
        className={`workbench-mode-switch__btn ${mode === 'mobile' ? 'is-active' : ''}`}
        onClick={() => onChange('mobile')}
        data-testid="switch-mobile-mode"
      >
        <svg
          className="workbench-mode-switch__icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
          <line x1="12" y1="18" x2="12.01" y2="18" />
        </svg>
        <span>手机版</span>
      </button>

      <button
        type="button"
        role="radio"
        aria-checked={mode === 'desktop'}
        className={`workbench-mode-switch__btn ${mode === 'desktop' ? 'is-active' : ''}`}
        onClick={() => onChange('desktop')}
        data-testid="switch-desktop-mode"
      >
        <svg
          className="workbench-mode-switch__icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
          <line x1="8" y1="21" x2="16" y2="21" />
          <line x1="12" y1="17" x2="12" y2="21" />
        </svg>
        <span>电脑版</span>
      </button>
    </div>
  );
}
