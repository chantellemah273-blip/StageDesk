import type { SegmentOption } from '../common/SegmentedControl';
import { BottomSheet } from '../common/BottomSheet';

export function ParamSheet<T extends string | number>({
  open,
  title,
  options,
  value,
  onSelect,
  onClose,
}: {
  open: boolean;
  title: string;
  options: SegmentOption<T>[];
  value: T;
  onSelect: (value: T) => void;
  onClose: () => void;
}) {
  return (
    <BottomSheet open={open} title={title} onClose={onClose}>
      <div className="option-list" role="listbox" aria-label={title}>
        {options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            role="option"
            aria-selected={value === option.value}
            className={`option-list__item${value === option.value ? ' is-selected' : ''}`}
            onClick={() => {
              onSelect(option.value);
              onClose();
            }}
          >
            <span>
              <strong>{option.label}</strong>
              {option.hint && <small>{option.hint}</small>}
            </span>
            {value === option.value && <span className="option-list__check">✓</span>}
          </button>
        ))}
      </div>
    </BottomSheet>
  );
}
