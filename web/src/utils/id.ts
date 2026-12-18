let counter = 0;

export function makeId(prefix: string): string {
  counter += 1;
  const time = Date.now().toString(36).slice(-6);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${time}_${rand}_${counter.toString(36)}`;
}

export function makeAssetId(): string {
  return makeId('asset');
}
