import { useRef } from 'react';
import { BottomSheet } from '../common/BottomSheet';

export function ReferenceSheet({
  open,
  mode,
  subjectReference = false,
  onUpload,
  onPickFromLibrary,
  onClose,
}: {
  open: boolean;
  mode: 'image' | 'edit' | 'video';
  subjectReference?: boolean;
  onUpload: (file: File) => void;
  onPickFromLibrary: () => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const title = mode === 'video' ? (subjectReference ? '添加主体参考图（R2V）' : '添加首帧') : mode === 'edit' ? '添加原图' : '添加参考';
  const pickLabel = mode === 'video' ? (subjectReference ? '从资产库选择主体参考图' : '从资产库选择首帧') : '从资产库选择';

  return (
    <BottomSheet open={open} title={title} onClose={onClose}>
      <div className="reference-sheet">
        <button
          type="button"
          className="reference-sheet__item"
          data-testid="reference-upload"
          onClick={() => inputRef.current?.click()}
        >
          <span className="reference-sheet__icon">📤</span>
          <span>
            <strong>从手机上传</strong>
          </span>
        </button>
        <button
          type="button"
          className="reference-sheet__item"
          data-testid="reference-library"
          onClick={() => {
            onClose();
            onPickFromLibrary();
          }}
        >
          <span className="reference-sheet__icon">🗂</span>
          <span>
            <strong>{pickLabel}</strong>
          </span>
        </button>
        <input
          ref={inputRef}
          type="file"
          hidden
          accept="image/*"
          data-testid="reference-file-input"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) onUpload(file);
            event.target.value = '';
          }}
        />
      </div>
    </BottomSheet>
  );
}
