const paths = {
  director: 'M12 2.5c.8 6 3.5 8.7 9.5 9.5-6 .8-8.7 3.5-9.5 9.5-.8-6-3.5-8.7-9.5-9.5 6-.8 8.7-3.5 9.5-9.5Z',
  timeline: 'M10 6H4a1 1 0 0 0-1 1v3a1 1 0 0 0 1 1h6m4-5h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3m-4 3H7a1 1 0 0 0-1 1v3a1 1 0 0 0 1 1h3m4-5h6a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-6M12 3v19',
  back: 'm11 5-7 7 7 7M4 12h16',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  film: 'M4 4h16v16H4zM8 4v16m8-16v16M4 9h4m-4 6h4m8-6h4m-4 6h4',
  export: 'M12 16V3m-5 5 5-5 5 5M4 13v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7',
  q480: 'M4.5 6h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm5 8.2V9.8L6.4 13h3.8m2.1-1a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5Zm0 0a1.05 1.05 0 1 1 0-2.1 1.05 1.05 0 0 1 0 2.1Zm4.15-2.15c1 0 1.35.85 1.35 2.3s-.35 2.3-1.35 2.3-1.35-.85-1.35-2.3.35-2.3 1.35-2.3Z',
  q1080: 'M4.5 6h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM7.3 9.5v5m0-2.5h3.4m0-2.5v5m2.6-5h1.3a2.5 2.5 0 0 1 0 5h-1.3v-5Z',
  check: 'm5 12 4 4L19 6',
  play: 'M8 5v14l12-7L8 5Z',
  pause: 'M9 5v14M15 5v14',
  sound: 'M3 9h4l5-4v14l-5-4H3Zm13 0a4 4 0 0 1 0 6m2-9a8 8 0 0 1 0 12',
  mute: 'M3 9h4l5-4v14l-5-4H3Zm13 1 5 5m0-5-5 5',
  undo: 'm9 4-5 5 5 5M4 9h10a5 5 0 0 1 0 10h-3',
  redo: 'm15 4 5 5-5 5m5-5H10a5 5 0 0 0 0 10h3',
  split: 'm8.2 9.4 12 10.6M8.2 14.6l12-10.6M9 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm0 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  trash: 'M4 6h16M9 6V3h6v3m3 0-1 15H7L6 6m4 4v7m4-7v7',
  retry: 'M20 4v6h-6m6 0a8 8 0 1 0-.8 7',
};
export type TimelineIconName = keyof typeof paths;

export function TimelineIcon({ name }: { name: TimelineIconName }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'q480' || name === 'q1080' ? .95 : 1.35}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
