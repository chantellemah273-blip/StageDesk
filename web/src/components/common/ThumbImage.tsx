import type { ComponentProps } from 'react';

export function ThumbImage({ fallbackSrc, onError, ...props }: ComponentProps<'img'> & { fallbackSrc?: string }) {
  return <img {...props} onError={event => {
    const image = event.currentTarget;
    if (fallbackSrc && image.getAttribute('src') !== fallbackSrc) image.src = fallbackSrc;
    else onError?.(event);
  }} />;
}
