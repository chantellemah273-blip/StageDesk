import { MODEL_GROUPS, selectableModels, creationModelDescription } from '../../config/creationModels';
import { BottomSheet } from '../common/BottomSheet';
import { useBackend } from '../../context/BackendContext';

export function ModelPickerSheet({
  open,
  value,
  onSelect,
  onClose,
}: {
  open: boolean;
  value: string;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const models = selectableModels().filter(model => model.mode !== 'video');
  const adapter = useBackend();
  return (
    <BottomSheet open={open} title="选择模型" onClose={onClose}>
      <div className="model-picker" role="listbox" aria-label="创作模型">
        {MODEL_GROUPS.filter((group) => models.some((model) => model.group === group.group)).map((group) => (
          <section key={group.group} className="model-picker__group">
            <h3>{group.label}</h3>
            <div className="option-list">
              {models.filter((model) => model.group === group.group).map((model) => (
                <button
                  key={model.model_id}
                  type="button"
                  role="option"
                  aria-selected={value === model.model_id}
                  className={`option-list__item${value === model.model_id ? ' is-selected' : ''}`}
                  onClick={() => {
                    onSelect(model.model_id);
                    onClose();
                  }}
                >
                  <span>
                    <strong>{model.label}</strong>
                    <small>{creationModelDescription(model, adapter.capabilities?.real_jobs)}</small>
                  </span>
                  {value === model.model_id && <span className="option-list__check">✓</span>}
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </BottomSheet>
  );
}
