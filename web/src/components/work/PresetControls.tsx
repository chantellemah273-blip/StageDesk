import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PromptPreset, PromptPresetInput } from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import { useToast } from '../../context/ToastContext';
import type { CreationMode } from '../../config/creationModels';
import { Field } from '../common/Field';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { AnchoredPopover } from '../common/AnchoredPopover';

type PresetKind = 'style' | 'edit' | 'video';
export function presetInput(kind: PresetKind, name: string, prompt: string, active = false): PromptPresetInput {
  return { name, prompt, scope: kind === 'video' ? 'video' : 'image', apply_mode: 'append', active };
}

export function PresetControls({
  mode,
  currentPrompt,
  onActiveStylePackChange,
  styleOverride,
  onUserStyleChange,
  onCatalogChange,
}: {
  mode: CreationMode;
  /** The visible input box: read to prefill 新建, never written by 指令. */
  currentPrompt: string;
  onActiveStylePackChange?: (preset: PromptPreset | null) => void;
  styleOverride?: PromptPreset | null;
  onUserStyleChange?: (preset: PromptPreset | null) => void;
  onCatalogChange?: () => void;
}) {
  const adapter = useBackend();
  const toast = useToast();
  const kind: PresetKind = mode === 'video' ? 'video' : 'style';
  const copy = { label: '指令', newTitle: '新建指令', editTitle: '编辑指令', nameLabel: '名称', promptLabel: '指令内容', promptPlaceholder: '描述画面风格、创作要求或视频运镜…', manageLabel: '管理指令', manageTitle: '管理指令', empty: '还没有指令' };

  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [form, setForm] = useState<{ target: PromptPreset | null } | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PromptPreset | null>(null);
  const [busy, setBusy] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      setPresets(await adapter.listPromptPresets());
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '预设加载失败');
    }
  }, [adapter]);

  useEffect(() => {
    void load();
  }, [load]);

  // Switching 文生图/改图 must not leave the other kind's menu hanging open.
  useEffect(() => {
    setMenuOpen(false);
  }, [kind]);

  const listed = useMemo(() => presets.filter(p => (p.scope === 'video') === (kind === 'video')), [presets, kind]);
  const activeStylePack = useMemo(() => listed.find(p => p.active) ?? null, [listed]);
  const displayedStylePack = styleOverride === undefined ? activeStylePack : styleOverride;

  // Tell the composer which style prompt (if any) to append on submit.
  useEffect(() => {
    onActiveStylePackChange?.(activeStylePack);
  }, [activeStylePack, onActiveStylePackChange]);

  const fail = useCallback(
    (error: unknown, fallback: string) => {
      toast.show(error instanceof Error ? error.message : fallback, 'error');
    },
    [toast],
  );

  const save = async (name: string, prompt: string) => {
    setBusy(true);
    try {
      if (form?.target) {
        // Editing keeps the current mounted state; only the text changes.
        await adapter.updatePromptPreset(form.target.id, {
          ...presetInput(kind, name, prompt, form.target.active),
        });
        toast.show('已保存', 'success');
      } else {
        // A new directive becomes active within its image/video group.
        const preset = await adapter.createPromptPreset(presetInput(kind, name, prompt, true));
        onUserStyleChange?.(preset);
        toast.show('指令已启用', 'success');
      }
      await load();
      onCatalogChange?.();
      setForm(null);
    } catch (error) {
      fail(error, '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (preset: PromptPreset) => {
    setBusy(true);
    try {
      await adapter.deletePromptPreset(preset.id);
      if (displayedStylePack?.id === preset.id) onUserStyleChange?.(null);
      await load();
      onCatalogChange?.();
      toast.show('已删除', 'success');
    } catch (error) {
      fail(error, '删除失败');
    } finally {
      setBusy(false);
      setDeleteTarget(null);
    }
  };

  /** 未启用: un-mount the current 指令 without deleting it. */
  const disableStylePack = async () => {
    if (!activeStylePack && !displayedStylePack) return;
    setMenuOpen(false);
    if (!activeStylePack) { onUserStyleChange?.(null); return; }
    try {
      await adapter.updatePromptPreset(activeStylePack.id, {
        name: activeStylePack.name,
        prompt: activeStylePack.prompt,
        scope: activeStylePack.scope,
        apply_mode: activeStylePack.apply_mode,
        active: false,
      });
      await load();
      onUserStyleChange?.(null);
    } catch (error) {
      fail(error, '关闭指令失败');
    }
  };

  const triggerText = displayedStylePack ? `指令 · ${displayedStylePack.name}` : '指令';

  return (
    <div className="preset-row" data-testid="preset-row" data-preset-kind={kind}>
      <span className="preset-row__label">{copy.label}</span>
      <button
        type="button"
        className={`chip${displayedStylePack ? ' is-selected' : ''}`}
        data-testid="preset-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        ref={triggerRef}
        onClick={() => setMenuOpen((open) => !open)}
      >
        {triggerText} <span aria-hidden="true">▾</span>
      </button>
      <button
        type="button"
        className="btn btn--ghost btn--small"
        data-testid="preset-new"
        onClick={() => setForm({ target: null })}
      >
        + 新建
      </button>

      <AnchoredPopover
        open={menuOpen}
        anchorRef={triggerRef}
        onClose={() => setMenuOpen(false)}
        panelClassName="preset-menu__panel"
        backdropClassName="preset-menu__backdrop"
        ariaLabel={copy.label}
        role="menu"
        testId="preset-menu"
        backdropTestId="preset-menu-backdrop"
      >
            {(
              <button
                type="button"
                role="menuitem"
                className={`preset-menu__item${activeStylePack ? '' : ' is-selected'}`}
                data-testid="preset-option-off"
                onClick={() => void disableStylePack()}
              >
                未启用
              </button>
            )}
            {listed.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="menuitem"
                className={`preset-menu__item${preset.active ? ' is-selected' : ''}`}
                data-testid="preset-option"
                onClick={() => {
                  setMenuOpen(false);
                  {
                    // 指令: mount it and stay silent in the input box.
                    void (async () => {
                      try {
                        if (!preset.active) {
                          await adapter.updatePromptPreset(preset.id, {
                            name: preset.name,
                            prompt: preset.prompt,
                            scope: preset.scope,
                            apply_mode: preset.apply_mode,
                            active: true,
                          });
                          await load();
                        }
                        onUserStyleChange?.(preset);
                        toast.show(`指令已启用：${preset.name}`, 'success');
                      } catch (error) {
                        fail(error, '启用指令失败');
                      }
                    })();
                  }
                }}
              >
                <span className="preset-menu__text">{preset.name}</span>
                {preset.active && <span className="preset-menu__check">✓</span>}
              </button>
            ))}
            {listed.length === 0 && <p className="preset-menu__note">{loadError ?? copy.empty}</p>}
            {listed.length > 0 && loadError && <p className="preset-menu__note">{loadError}</p>}
            <div className="preset-menu__sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="preset-menu__item preset-menu__item--manage"
              data-testid="preset-manage"
              onClick={() => {
                setMenuOpen(false);
                setManageOpen(true);
              }}
            >
              {copy.manageLabel}
            </button>
      </AnchoredPopover>

      {form && createPortal((
        <PresetForm
          key={form.target?.id ?? `new-${kind}`}
          title={form.target ? copy.editTitle : copy.newTitle}
          nameLabel={copy.nameLabel}
          promptLabel={copy.promptLabel}
          placeholder={copy.promptPlaceholder}
          initialName={form.target?.name ?? ''}
          initialPrompt={form.target?.prompt ?? currentPrompt}
          busy={busy}
          onCancel={() => setForm(null)}
          onSave={(name, prompt) => void save(name, prompt)}
        />
      ), document.body)}

      {manageOpen && createPortal((
        <div className="confirm" role="dialog" aria-modal="true" aria-label={copy.manageTitle} data-testid="preset-manage-modal">
          <button type="button" className="confirm__backdrop" aria-label="关闭" onClick={() => setManageOpen(false)} />
          <div className="confirm__panel">
            <h2 className="confirm__title">{copy.manageTitle}</h2>
            {listed.length === 0 ? (
              <p className="confirm__body">{loadError ?? copy.empty}</p>
            ) : (
              <div className="preset-manage__list">
                {listed.map((preset) => (
                  <div className="preset-manage__row" key={preset.id} data-testid="preset-manage-row">
                    <span className="preset-manage__text">
                      <strong>{preset.name}</strong>
                      <small>{preset.prompt}</small>
                    </span>
                    <button
                      type="button"
                      className="btn btn--ghost btn--small"
                      data-testid="preset-edit"
                      onClick={() => {
                        setManageOpen(false);
                        setForm({ target: preset });
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--small btn--danger"
                      data-testid="preset-delete"
                      onClick={() => setDeleteTarget(preset)}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="confirm__actions">
              <button type="button" className="btn btn--ghost" onClick={() => setManageOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ), document.body)}

      {deleteTarget && createPortal(<ConfirmDialog
        open={deleteTarget !== null}
        title={`删除「${deleteTarget?.name ?? ''}」？`}
        body={
          kind === 'style'
            ? '删除后该指令不再可用；如果它正在启用，指令会回到「未启用」。'
            : '删除后该指令不再可用，已填入输入框的内容不受影响。'
        }
        confirmLabel="删除"
        busy={busy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && void remove(deleteTarget)}
        testId="preset-delete-confirm"
      />, document.body)}
    </div>
  );
}

/** 新建 / 编辑 form. Mounted per target so its fields start from the right text. */
function PresetForm({
  title,
  nameLabel,
  promptLabel,
  placeholder,
  initialName,
  initialPrompt,
  busy,
  onCancel,
  onSave,
}: {
  title: string;
  nameLabel: string;
  promptLabel: string;
  placeholder: string;
  initialName: string;
  initialPrompt: string;
  busy: boolean;
  onCancel: () => void;
  onSave: (name: string, prompt: string) => void;
}) {
  const [name, setName] = useState(initialName);
  const [prompt, setPrompt] = useState(initialPrompt);
  const valid = name.trim().length > 0 && prompt.trim().length > 0;
  const submit = () => {
    if (valid && !busy) onSave(name.trim(), prompt.trim());
  };

  return (
    <div className="confirm" role="dialog" aria-modal="true" aria-label={title} data-testid="preset-form">
      <button type="button" className="confirm__backdrop" aria-label="取消" onClick={onCancel} />
      {/* Deliberately NOT a <form>: this dialog renders inside the composer's
          <form>, and a nested form's submit event bubbles to the composer,
          which would start a generation when the user only pressed 保存. */}
      <div className="confirm__panel">
        <h2 className="confirm__title">{title}</h2>
        <Field label={nameLabel}>
          <input
            className="preset-form__input"
            value={name}
            data-testid="preset-form-name"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submit();
              }
            }}
          />
        </Field>
        <Field label={promptLabel}>
          <textarea
            className="preset-form__text"
            rows={4}
            value={prompt}
            placeholder={placeholder}
            data-testid="preset-form-prompt"
            onChange={(event) => setPrompt(event.target.value)}
          />
        </Field>
        <div className="confirm__actions">
          <button type="button" className="btn btn--ghost" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn--primary" disabled={!valid || busy} data-testid="preset-form-save" onClick={submit}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
