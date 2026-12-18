/** An open aperture: two brush-cut planes around a clear beam of light. */
export function DesktopBrandMark({ className = 'desktop-brand-mark' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" role="img" aria-label="StageDesk" focusable="false">
      <path d="M8 42 25 9 55 5 37 22 28 23 20 39Z" fill="currentColor" />
      <path d="m9 58 18-18 9-1 9-17 12-4-17 33Z" fill="currentColor" opacity=".66" />
      <path d="m23 34 15-8-8 15Z" fill="currentColor" opacity=".92" />
    </svg>
  );
}
export function DesktopBrandHeader() {
  return (
    <div className="desktop-brand-header" data-testid="desktop-brand-header">
      <span className="desktop-brand-header__emblem"><DesktopBrandMark /></span>
      <span className="desktop-brand-header__type">
        <span className="desktop-brand-header__name">StageDesk</span>
        <span className="desktop-brand-header__sub">CREATIVE STUDIO</span>
      </span>
    </div>
  );
}
