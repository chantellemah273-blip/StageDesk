export function ComposerChip({
  label,
  onClick,
  active = false,
  disabled = false,
  testId,
  title,
}: {
  label: string;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
  testId?: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={`composer-chip${active ? ' is-active' : ''}`}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      title={title}
      aria-label={title ?? label}
    >
      <span>{label}</span>
      <i aria-hidden="true">⌄</i>
    </button>
  );
}
