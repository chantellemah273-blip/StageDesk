import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Asset } from '../../types/domain';
import { ThumbImage } from '../../components/common/ThumbImage';
import { MAX_IMAGE_REFERENCES } from './canvasModel';

export interface CanvasMentionCandidate {
  sourceId: string;
  asset: Asset;
  modelId: string;
  model: string;
  label: string;
}

interface MentionRange { start: number; end: number; query: string }
type MentionOption = { asset?: Asset; index: number; title: string; detail: string; modelId?: string; sourceId?: string }
const mentionGroups = [['当前参考图', false], ['画布中的图片（自动连线）', true]] as const;

function mentionRange(value: string, caret: number): MentionRange | null {
  const match = /(?:^|[\s\p{P}])(@([^@\r\n，。！？；、]*))$/u.exec(value.slice(0, caret));
  if (!match || /^[ \t]|^图\d+[ \t]/.test(match[2])) return null;
  return { start: caret - match[1].length, end: caret, query: match[2].trim().toLowerCase() };
}

function Thumbnail({ asset }: { asset?: Asset }) {
  return asset && !asset.missing ? <ThumbImage src={asset.thumb_url ?? asset.url} fallbackSrc={asset.url} alt="" loading="lazy" decoding="async" draggable={false} /> : <span className="canvas-ref-placeholder" aria-hidden="true">▧</span>;
}

export function CanvasPromptInput({ prompt, refs, assets, video, videoSlotLabels, batch, locked, disabled, previewSource, waitingForSource, onChange, onRemove, onHover, getCandidates, onConnect }: {
  prompt: string; refs: string[]; assets: Record<string, Asset>; video: boolean; batch: boolean; locked: boolean; disabled: boolean;
  videoSlotLabels?: readonly string[];
  previewSource?: { asset: Asset; label: string; onPreview: (asset: Asset) => void };
  waitingForSource?: boolean;
  onChange: (value: string) => void; onRemove: (index: number) => void; onHover?: (assetId?: string) => void;
  getCandidates?: () => CanvasMentionCandidate[]; onConnect?: (sourceId: string, insert: (index: number) => string) => boolean;
}) {
  const listId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<MentionRange | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);
  const open = !locked && !!range;
  const usableCount = batch ? 1 : video ? videoSlotLabels?.length ?? 1 : MAX_IMAGE_REFERENCES;
  const optionDetail = batch ? '当前处理图片' : video ? '首帧图片' : '';
  const options: MentionOption[] = open ? [
    ...refs.slice(0, usableCount).flatMap<MentionOption>((id, i) => {
      const asset = assets[id];
      return asset && !asset.missing ? [{ asset: batch ? undefined : asset, index: i + 1, title: batch ? optionDetail : asset.title, detail: batch ? '' : videoSlotLabels?.[i] ?? optionDetail }] : [];
    }),
    ...(getCandidates?.() ?? []).map(({ asset, sourceId, model, modelId, label }) => ({ asset, index: 0, title: asset.title, detail: `${label} · ${model}`, modelId, sourceId })),
  ].filter(option => [option.index ? `图${option.index}` : '', option.title, option.detail, option.modelId]
    .some(value => value?.toLowerCase().includes(range.query))) : [];
  const selectedIndex = Math.min(activeIndex, options.length - 1);
  useLayoutEffect(() => {
    if (caret === null) return;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(caret, caret);
    setCaret(null);
  }, [caret]);
  useLayoutEffect(() => {
    if (!open || selectedIndex < 0 || !menu.current) return;
    const option = document.getElementById(`${listId}-${selectedIndex}`);
    if (!option) return;
    const viewport = menu.current.getBoundingClientRect(), row = option.getBoundingClientRect();
    if (row.bottom > viewport.bottom) menu.current.scrollTop += row.bottom - viewport.bottom;
    else if (row.top < viewport.top) menu.current.scrollTop += row.top - viewport.top;
  }, [open, selectedIndex, listId]);

  function detect(element: HTMLTextAreaElement) {
    setRange(locked || element.selectionStart !== element.selectionEnd ? null : mentionRange(element.value, element.selectionStart));
    setActiveIndex(0);
  }
  function showOptions() {
    const input = textarea.current!;
    const { selectionStart: start, selectionEnd: end } = input;
    input.focus();
    setRange((start === end && mentionRange(input.value, start)) || { start, end, query: '' });
    setActiveIndex(0);
  }
  function insert(index: number, replacement?: MentionRange, sourceId?: string) {
    const input = textarea.current!;
    const { start, end } = replacement ?? { start: input.selectionStart, end: input.selectionEnd };
    let nextCaret = start;
    const replace = (slot: number) => {
      const token = `@图${slot} `;
      nextCaret = start + token.length;
      return prompt.slice(0, start) + token + prompt.slice(end).replace(/^[^\S\r\n]+/, '');
    };
    if (sourceId) {
      if (!onConnect?.(sourceId, replace)) return;
    } else onChange(replace(index));
    setRange(null);
    setCaret(nextCaret);
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); setRange(null);
    } else if (options.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      setActiveIndex((selectedIndex + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length);
    } else if (selectedIndex >= 0 && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      event.preventDefault();
      const option = options[selectedIndex];
      insert(option.index, range ?? undefined, option.sourceId);
    }
  }
  const canShowOptions = !locked && (refs.length > 0 || (!batch && !!getCandidates));
  const summarizeRefs = batch && refs.length > MAX_IMAGE_REFERENCES;
  function sourcePreview(showLabel: boolean) {
    if (!previewSource) return null;
    const { asset, label, onPreview } = previewSource;
    return <button type="button" className="canvas-ref-preview" aria-label={'预览' + label} title={'预览' + label} onClick={() => onPreview(asset)}>
      <ThumbImage src={asset.thumb_url ?? asset.url} fallbackSrc={asset.url} alt={label} loading="lazy" decoding="async" draggable={false} />
      {showLabel && <span>{label}</span>}
    </button>;
  }
  return <div className="canvas-prompt-input" onPointerDown={e => e.stopPropagation()}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setRange(null); }}>
    {(refs.length > 0 || previewSource || waitingForSource) && <div className="canvas-ref-strip" aria-label="参考图序号">
      {previewSource && (summarizeRefs || !refs.includes(previewSource.asset.asset_id)) &&
        <div className="canvas-ref-chip" onMouseEnter={() => onHover?.(previewSource.asset.asset_id)} onMouseLeave={() => onHover?.(undefined)}>
          {sourcePreview(true)}
        </div>}
      {waitingForSource && <span className="canvas-ref-summary" role="status">等待上段尾帧</span>}
      {summarizeRefs ? <span className="canvas-ref-summary">已加载 {refs.length} 张</span>
        : refs.map((id, index) => {
          const image = assets[id], slot = index + 1;
          const usable = !locked && slot <= usableCount && image && !image.missing;
          const hasSourcePreview = previewSource?.asset.asset_id === id && refs.indexOf(id) === index;
          const label = videoSlotLabels?.[index] ?? (hasSourcePreview && previewSource.label === '尾帧' ? '尾帧' : '图' + slot);
          const caption = <>{!hasSourcePreview && <Thumbnail asset={image} />}<span>{label}</span></>;
          return <div className="canvas-ref-chip" key={id + '-' + index} onMouseEnter={() => onHover?.(id)} onMouseLeave={() => onHover?.(undefined)}>
            {hasSourcePreview && sourcePreview(false)}
            {usable ? <button type="button" aria-label={'插入 @图' + slot} onMouseDown={e => e.preventDefault()} onClick={() => insert(slot)}>{caption}</button>
              : <span className="canvas-ref-label">{caption}</span>}
            {!locked && <button type="button" className="canvas-ref-remove" aria-label={'移除参考图 ' + slot} onClick={() => { setRange(null); onRemove(index); }}>×</button>}
          </div>;
        })}
    </div>}
    <div className={canShowOptions ? 'canvas-prompt-row has-mention' : 'canvas-prompt-row'}>
      <textarea ref={textarea} aria-label="提示词" placeholder={batch ? '一条指令，让每张图片动起来…' : '描述你想看见的画面…'}
        value={prompt} disabled={disabled} aria-controls={open ? listId : undefined} aria-autocomplete="list"
        aria-activedescendant={open && selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined}
        onChange={e => { onChange(e.currentTarget.value); if (!(e.nativeEvent as InputEvent).isComposing) detect(e.currentTarget); }}
        onCompositionEnd={e => detect(e.currentTarget)} onClick={e => detect(e.currentTarget)}
        onKeyUp={e => { if (!e.nativeEvent.isComposing && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) detect(e.currentTarget); }}
        onKeyDown={keyDown} />
      {canShowOptions && <button type="button" className="canvas-mention-trigger" aria-label="引用参考图" aria-haspopup="listbox" aria-expanded={open}
        onMouseDown={e => e.preventDefault()} onClick={showOptions}>@</button>}
    </div>
    {open && <div ref={menu} className="canvas-mention-menu canvas-glass" id={listId} role="listbox" aria-label="引用参考图候选">
      {mentionGroups.map(([label, canvas]) => {
        const group = options.flatMap((option, index) => !!option.sourceId === canvas ? [{ option, index }] : []);
        return group.length > 0 && <div key={label} role="group" aria-label={label}>
          <div className="canvas-mention-heading" aria-hidden="true">{canvas ? '画布中的图片' : label}</div>
          {group.map(({ option, index }) => <button type="button" role="option" tabIndex={-1} id={`${listId}-${index}`} key={option.sourceId ?? option.index}
              aria-selected={index === selectedIndex} onMouseDown={e => e.preventDefault()} onClick={() => insert(option.index, range, option.sourceId)}>
              {option.asset && <Thumbnail asset={option.asset} />}
              <span className="canvas-mention-option-text"><strong>{option.index ? `图${option.index} · ` : ''}{option.title}</strong>{option.detail && <small>{option.detail}</small>}</span>
              {option.sourceId && <span className="canvas-mention-link">连线</span>}
            </button>)}
        </div>;
      })}
      {!options.length && <div className="canvas-mention-heading">没有匹配的参考图</div>}
    </div>}
  </div>;
}
