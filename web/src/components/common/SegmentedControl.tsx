export interface SegmentOption<T extends string | number> {
  value: T;
  label: string;
  hint?: string;
}

export function SegmentedControl<T extends string | number>({
  options,
  value,
  onChange,
  name,
}: {
  options: SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  name: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={name}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            className={`segmented__item${selected ? ' is-selected' : ''}`}
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
          >
            <span className="segmented__label">{option.label}</span>
            {option.hint && <span className="segmented__hint">{option.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}
