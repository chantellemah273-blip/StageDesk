import type { AspectRatio, VideoResolution } from '../../types/domain';
import { DesktopDropdown } from './DesktopDropdown';

export interface VideoRatioOption {
  value: AspectRatio;
  label: string;
  hint: string;
  dims360: string;
  dims480: string;
  dims720: string;
}

export const VIDEO_RATIO_OPTIONS: VideoRatioOption[] = [
  { value: '16:9', label: '16:9', hint: '横屏', dims360: '608×352', dims480: '864×480', dims720: '1280×720' },
  { value: '1:1', label: '1:1', hint: '方形', dims360: '512×512', dims480: '640×640', dims720: '960×960' },
  { value: '3:4', label: '3:4', hint: '人像', dims360: '480×640', dims480: '576×768', dims720: '816×1088' },
  { value: '9:16', label: '9:16', hint: '竖屏', dims360: '352×608', dims480: '480×864', dims720: '720×1280' },
];

function dimsForResolution(opt: VideoRatioOption | undefined, resolution: VideoResolution): string | undefined {
  if (!opt) return undefined;
  if (resolution === '720p') return opt.dims720;
  if (resolution === '480p') return opt.dims480;
  return opt.dims360;
}

export function DesktopVideoParamsDropdown({
  isOpen,
  onClose,
  onToggle,
  aspectRatio,
  onChangeRatio,
  resolution = '360p',
  onChangeResolution,
  supportedResolutions = ['360p', '480p'],
}: {
  isOpen: boolean;
  onClose: () => void;
  onToggle: () => void;
  aspectRatio: AspectRatio;
  onChangeRatio: (ratio: AspectRatio) => void;
  resolution?: VideoResolution;
  onChangeResolution: (res: VideoResolution) => void;
  supportedResolutions?: VideoResolution[];
}) {
  const currentRatioOpt = VIDEO_RATIO_OPTIONS.find((opt) => opt.value === aspectRatio);
  const currentPixelDims = dimsForResolution(currentRatioOpt, resolution);
  const resolutionDisplay = resolution === '720p' ? '720P' : resolution === '480p' ? '480P' : '360P';
  const supports720p = supportedResolutions.includes('720p');

  return (
    <DesktopDropdown
      isOpen={isOpen}
      onClose={onClose}
      preferredPlacement="top"
      align="left"
      minWidth={290}
      dataTestId="composer-video-params-dropdown"
      className="desktop-video-params-dropdown"
      trigger={
        <button
          type="button"
          className="desktop-toolbar-btn desktop-toolbar-btn--select desktop-param-chip"
          onClick={onToggle}
          data-testid="composer-video-params-btn"
          aria-expanded={isOpen}
          aria-label={`视频参数：${aspectRatio} · ${resolutionDisplay}`}
          title={`当前参数：${aspectRatio} (${currentPixelDims}) · ${resolutionDisplay}`}
        >
          <span>{aspectRatio} · {resolutionDisplay}</span>
          <span className="desktop-btn__chevron">▾</span>
        </button>
      }
    >
      <div className="desktop-video-params-panel" data-testid="desktop-video-params-panel">
        {/* Section 1: 选择比例 */}
        <div className="desktop-video-params-section">
          <div className="desktop-video-params-label">
            <span>选择比例</span>
            <span className="desktop-video-params-dims">
              {currentPixelDims}
            </span>
          </div>
          <div className="desktop-video-ratio-grid" role="radiogroup" aria-label="选择比例">
            {VIDEO_RATIO_OPTIONS.map((opt) => {
              const isSelected = aspectRatio === opt.value;
              const pixelText = dimsForResolution(opt, resolution);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`desktop-video-ratio-card ${isSelected ? 'is-selected' : ''}`}
                  title={`${opt.label} (${pixelText})`}
                  onClick={() => onChangeRatio(opt.value)}
                  data-testid={`video-ratio-${opt.value.replace(':', '-')}`}
                >
                  <div className="desktop-video-ratio-card__preview" aria-hidden="true">
                    <span className={`desktop-ratio-box desktop-ratio-box--${opt.value.replace(':', '-')}`} />
                  </div>
                  <span className="desktop-video-ratio-card__label">{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Section 2: 选择分辨率 */}
        <div className="desktop-video-params-section">
          <div className="desktop-video-params-label">选择分辨率</div>
          <div className="desktop-video-segmented-group" role="radiogroup" aria-label="选择分辨率">
            <button
              type="button"
              role="radio"
              aria-checked={resolution === '360p'}
              className={`desktop-video-segmented-btn ${resolution === '360p' ? 'is-selected' : ''}`}
              data-testid="video-resolution-360p"
              title="360P 流畅档 (608×352)"
              onClick={() => onChangeResolution('360p')}
            >
              <span>360P</span>
              <span className="desktop-video-sparkle" aria-hidden="true">✦</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={resolution === '480p'}
              className={`desktop-video-segmented-btn ${resolution === '480p' ? 'is-selected' : ''}`}
              data-testid="video-resolution-480p"
              title="480P 高清档 (864×480)"
              onClick={() => onChangeResolution('480p')}
            >
              <span>480P</span>
              <span className="desktop-video-sparkle" aria-hidden="true">✦</span>
            </button>
            {supports720p && (
              <button
                type="button"
                role="radio"
                aria-checked={resolution === '720p'}
                className={`desktop-video-segmented-btn ${resolution === '720p' ? 'is-selected' : ''}`}
                data-testid="video-resolution-720p"
                title={`720P 原生高清 (${currentRatioOpt?.dims720 ?? '1280×720'} · 已开防爆显存，耗时偏长)`}
                onClick={() => onChangeResolution('720p')}
              >
                <span>720P</span>
                <span className="desktop-video-sparkle" aria-hidden="true">✦</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </DesktopDropdown>
  );
}

export function DesktopVideoDurationDropdown({
  isOpen,
  onClose,
  onToggle,
  duration = 5,
  onChangeDuration,
}: {
  isOpen: boolean;
  onClose: () => void;
  onToggle: () => void;
  duration?: 5 | 7 | number;
  onChangeDuration: (dur: 5 | 7) => void;
}) {
  const currentDuration = duration === 7 ? 7 : 5;
  const frameCount = currentDuration === 7 ? 158 : 124;

  return (
    <DesktopDropdown
      isOpen={isOpen}
      onClose={onClose}
      preferredPlacement="top"
      align="left"
      minWidth={280}
      dataTestId="composer-video-duration-dropdown"
      className="desktop-video-duration-dropdown"
      trigger={
        <button
          type="button"
          className="desktop-toolbar-btn desktop-toolbar-btn--select desktop-param-chip"
          onClick={onToggle}
          data-testid="composer-video-duration-btn"
          aria-expanded={isOpen}
          title={`视频时长：${currentDuration}s (${frameCount} 帧 · 24fps)`}
        >
          <span>{currentDuration}s</span>
          <span className="desktop-btn__chevron">▾</span>
        </button>
      }
    >
      <div className="desktop-video-duration-panel" data-testid="desktop-video-duration-panel">
        <div className="desktop-video-slider-header">
          <span className="desktop-video-params-label">选择视频时长</span>
          <span className="desktop-video-slider-value" data-testid="video-duration-value">
            {currentDuration} 秒
          </span>
        </div>

        <div className="desktop-video-slider-container">
          <button
            type="button"
            className={`desktop-video-slider-tick ${currentDuration === 5 ? 'is-active' : ''}`}
            onClick={() => onChangeDuration(5)}
            data-testid="video-duration-tick-5"
            title="5 秒"
          >
            5s
          </button>
          <div className="desktop-video-slider-track-wrap">
            <input
              type="range"
              min={5}
              max={7}
              step={2}
              value={currentDuration}
              onChange={(e) => {
                const val = Number(e.target.value) >= 6 ? 7 : 5;
                onChangeDuration(val);
              }}
              className="desktop-video-slider-input"
              data-testid="video-duration-slider"
              aria-label="选择视频时长"
              aria-valuemin={5}
              aria-valuemax={7}
              aria-valuenow={currentDuration}
              aria-valuetext={`${currentDuration} 秒`}
              style={{
                '--slider-progress': currentDuration === 7 ? '100%' : '0%',
              } as React.CSSProperties}
            />
          </div>
          <button
            type="button"
            className={`desktop-video-slider-tick ${currentDuration === 7 ? 'is-active' : ''}`}
            onClick={() => onChangeDuration(7)}
            data-testid="video-duration-tick-7"
            title="7 秒"
          >
            7s
          </button>
        </div>

        <div className="desktop-video-duration-sub" data-testid="video-duration-sub">
          {frameCount} 帧 · 24fps
        </div>
      </div>
    </DesktopDropdown>
  );
}
