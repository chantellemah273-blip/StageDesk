import './fastModeButton.css';

export function FastModeButton({ pressed, onClick, disabled }: { pressed: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="video-fast-button" data-testid="video-fast-toggle"
      aria-label="快速模式" aria-pressed={pressed} disabled={disabled}
      title={pressed ? '快速模式：已开启（4步极速）' : '快速模式：已关闭（标准画质）'} onClick={onClick}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
        <path d="M13.7 2.8a.7.7 0 0 0-1.2-.4l-8 10.4a.75.75 0 0 0 .6 1.2h5.7l-.5 7.2a.7.7 0 0 0 1.2.5l8-10.5a.75.75 0 0 0-.6-1.2h-5.7l.5-7.2Z" />
      </svg>
    </button>
  );
}
