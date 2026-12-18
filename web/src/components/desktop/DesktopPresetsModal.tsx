import { useCallback, useEffect, useState } from 'react';
import type { PromptPreset } from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import { useToast } from '../../context/ToastContext';
import { ConfirmDialog } from '../common/ConfirmDialog';

export function DesktopPresetsModal({
  open,
  onClose,
  onPresetsChanged,
  onDirectiveChange,
  initialTab = 'image',
}: {
  open: boolean;
  initialTab?: 'image' | 'video';
  onClose: () => void;
  onPresetsChanged?: () => void;
  onDirectiveChange?: (group: 'image' | 'video', id: string, enabled: boolean) => void;
}) {
  const adapter = useBackend();
  const toast = useToast();

  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [activeTab, setActiveTab] = useState<'image' | 'video'>(initialTab);
  const [editingPreset, setEditingPreset] = useState<PromptPreset | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<PromptPreset | null>(null);
  const [saving, setSaving] = useState(false);

  const loadPresets = useCallback(async () => {
    try {
      const list = await adapter.listPromptPresets();
      setPresets(list);
    } catch {
      // Ignore load error
    }
  }, [adapter]);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      void loadPresets();
      setEditingPreset(null);
      setIsNew(false);
    }
  }, [open, loadPresets, initialTab]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingPreset || isNew) {
          setEditingPreset(null);
          setIsNew(false);
        } else {
          onClose();
        }
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open, editingPreset, isNew, onClose]);

  if (!open) return null;

  const currentPresets = presets.filter((p) =>
    activeTab === 'image' ? p.scope !== 'video' : p.scope === 'video',
  );

  const handleStartCreate = () => {
    setName('');
    setPrompt('');
    setIsNew(true);
    setEditingPreset(null);
  };

  const handleStartEdit = (p: PromptPreset) => {
    setName(p.name);
    setPrompt(p.prompt);
    setEditingPreset(p);
    setIsNew(false);
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      toast.show('请填写名称与提示词', 'error');
      return;
    }
    setSaving(true);
    try {
      if (editingPreset) {
        await adapter.updatePromptPreset(editingPreset.id, {
          name: trimmedName,
          prompt: trimmedPrompt,
          scope: activeTab,
          apply_mode: 'append',
          active: editingPreset.active,
        });
        toast.show('修改成功', 'success');
      } else {
        const created = await adapter.createPromptPreset({
          name: trimmedName,
          prompt: trimmedPrompt,
          scope: activeTab,
          apply_mode: 'append',
          active: true,
        });
        onDirectiveChange?.(activeTab, created.id, true);
        toast.show('新建成功', 'success');
      }
      await loadPresets();
      onPresetsChanged?.();
      setEditingPreset(null);
      setIsNew(false);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await adapter.deletePromptPreset(deleteTarget.id);
      onDirectiveChange?.(activeTab, deleteTarget.id, false);
      toast.show('已删除', 'success');
      setDeleteTarget(null);
      await loadPresets();
      onPresetsChanged?.();
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '删除失败', 'error');
    }
  };

  const handleToggleActive = async (p: PromptPreset) => {
    try {
      await adapter.updatePromptPreset(p.id, {
        name: p.name,
        prompt: p.prompt,
        scope: activeTab,
        apply_mode: 'append',
        active: !p.active,
      });
      await loadPresets();
      onDirectiveChange?.(activeTab, p.id, !p.active);
      onPresetsChanged?.();
      toast.show(!p.active ? `已启用指令：${p.name}` : `已停用指令：${p.name}`, 'success');
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '操作失败', 'error');
    }
  };

  return (
    <div
      className="desktop-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="指令管理"
      data-testid="desktop-presets-modal"
    >
      <div className="desktop-modal-panel desktop-modal-panel--wide">
        <header className="desktop-modal-header">
          <div className="desktop-modal-header__title-wrap">
            <h2 className="desktop-modal-title">指令管理</h2>
            <div className="desktop-tab-group">
              <button
                type="button"
                className={`desktop-tab ${activeTab === 'image' ? 'is-active' : ''}`}
                onClick={() => {
                  setActiveTab('image');
                  setIsNew(false);
                  setEditingPreset(null);
                }}
              >
                图片指令
              </button>
              <button
                type="button"
                className={`desktop-tab ${activeTab === 'video' ? 'is-active' : ''}`}
                onClick={() => {
                  setActiveTab('video');
                  setIsNew(false);
                  setEditingPreset(null);
                }}
              >
                视频指令
              </button>
            </div>
          </div>
          <button
            type="button"
            className="desktop-modal-close"
            onClick={onClose}
            aria-label="关闭窗口"
          >
            ×
          </button>
        </header>

        <div className="desktop-modal-body">
          {isNew || editingPreset ? (
            <div className="desktop-preset-editor">
              <h3 className="desktop-preset-editor__title">
                {isNew ? '新建指令' : '编辑指令'}
              </h3>

              <div className="desktop-form-group">
                <label className="desktop-form-label" htmlFor="directive-name">指令名称</label>
                <input
                  id="directive-name"
                  type="text"
                  className="desktop-input"
                  placeholder="例如：修仙玄幻黑红风"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={30}
                />
              </div>

              <div className="desktop-form-group">
                <label className="desktop-form-label" htmlFor="directive-prompt">
                  指令内容
                </label>
                <textarea
                  id="directive-prompt"
                  className="desktop-textarea"
                  rows={4}
                  placeholder={
                    activeTab === 'image'
                      ? '例如：国风修仙，黑红冷色调，宗门天才，写实电影质感…'
                      : '例如：缓慢推进镜头，微风吹动衣物，动作自然流畅…'
                  }
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </div>

              <div className="desktop-preset-editor__actions">
                <button
                  type="button"
                  className="desktop-btn desktop-btn--ghost desktop-btn--sm"
                  onClick={() => {
                    setIsNew(false);
                    setEditingPreset(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="desktop-btn desktop-btn--primary desktop-btn--sm"
                  disabled={saving}
                  onClick={() => void handleSave()}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          ) : (
            <div className="desktop-preset-list-wrap">
              <div className="desktop-preset-list-header">
                <span className="desktop-preset-list-count">
                  共 {currentPresets.length} 个
                  {activeTab === 'image' ? '指令' : '指令'}
                </span>
                <button
                  type="button"
                  className="desktop-btn desktop-btn--primary desktop-btn--sm"
                  onClick={handleStartCreate}
                  data-testid="preset-add-new-btn"
                >
                  + 新建指令
                </button>
              </div>

              {currentPresets.length === 0 ? (
                <div className="desktop-preset-empty">
                  <p>暂无指令</p>
                </div>
              ) : (
                <div className="desktop-preset-cards">
                  {currentPresets.map((p) => (
                    <div key={p.id} className="desktop-preset-card">
                      <div className="desktop-preset-card__head">
                        <strong className="desktop-preset-card__name">{p.name}</strong>
                        {p.active && (
                          <span className="desktop-preset-card__active-badge">当前已启用</span>
                        )}
                      </div>
                      <p className="desktop-preset-card__prompt">{p.prompt}</p>
                      <div className="desktop-preset-card__actions">
                        {(
                          <button
                            type="button"
                            className="desktop-btn desktop-btn--ghost desktop-btn--xs"
                            onClick={() => void handleToggleActive(p)}
                          >
                            {p.active ? '停用' : '启用'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="desktop-btn desktop-btn--ghost desktop-btn--xs"
                          onClick={() => handleStartEdit(p)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="desktop-btn desktop-btn--ghost desktop-btn--xs desktop-btn--danger"
                          onClick={() => setDeleteTarget(p)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <ConfirmDialog
          open={deleteTarget !== null}
          title={`确定删除指令“${deleteTarget?.name || ''}”？`}
          body="删除后将无法恢复。"
          confirmLabel="确定删除"
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void handleDelete()}
        />
      </div>
    </div>
  );
}
