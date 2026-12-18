
export const AGENT_ROLES = ['anchor', 'scene', 'storyboard', 'final', 'draft', 'rejected', 'upload'];
export const refPrefixForNode = node => node.type === 'audio' ? 'A' : node.type === 'stage3d' ? 'S' : (node.batchEnabled ?? node.type === 'batch_hub') ? 'B' : (node.creationMode ?? node.type) === 'video' ? 'V' : 'I';
export const formatRefCode = (prefix, number) => prefix + String(number).padStart(2, '0');
export function normalizeRefCode(raw) {
  const match = /^@?([IVBSA])(\d+)$/i.exec(String(raw ?? '').trim());
  const number = Number(match?.[2]);
  return Number.isSafeInteger(number) && number > 0 ? formatRefCode(match[1].toUpperCase(), number) : null;
}
export function allocateRefCode(counters, prefix) {
  const number = (counters?.[prefix] ?? 0) + 1;
  return { refCode: formatRefCode(prefix, number), counters: { I: 0, V: 0, B: 0, S: 0, A: 0, ...counters, [prefix]: number } };
}
export function ensureCanvasRefCodes(doc, existing) {
  const counters = Object.fromEntries(['I', 'V', 'B', 'S', 'A'].map(prefix => [
    prefix, Math.max(...[doc.refCounters?.[prefix], existing?.refCounters?.[prefix]].map(n => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER - 2000 ? n : 0)),
  ]));
  const oldNodes = new Map(existing?.nodes.map(n => [n.id, n.refCode]));
  const reserved = new Set(oldNodes.values());
  const used = new Set();
  const nodes = doc.nodes.map(node => {
    const refCode = normalizeRefCode(oldNodes.get(node.id) ?? node.refCode);
    const num = Number(refCode?.slice(1));
    if (!refCode || (node.type === 'stage3d') !== (refCode[0] === 'S') || (node.type === 'audio') !== (refCode[0] === 'A') ||
      used.has(refCode) || (existing && !oldNodes.has(node.id)
      && (reserved.has(refCode) || num <= (existing.refCounters?.[refCode[0]] ?? 0)))) return { ...node, refCode: undefined };
    used.add(refCode);
    counters[refCode[0]] = Math.max(counters[refCode[0]], num);
    return node.refCode === refCode ? node : { ...node, refCode };
  });
  for (const node of nodes.filter(n => !n.refCode).sort((a, b) => Math.round(a.y / 80) - Math.round(b.y / 80) || a.x - b.x)) {
    const prefix = refPrefixForNode(node);
    node.refCode = formatRefCode(prefix, ++counters[prefix]);
  }
  return { ...doc, nodes, refCounters: counters };
}
export function distillPromptNote(prompt, fallbackLabel = '') {
  return Array.from((String(prompt ?? '').replace(/(?:大师杰作|最高画质|超高画质|高画质|masterpiece|best quality|high quality|\b[48]k\b)/gi, '')
    .replace(/\s+/g, ' ').replace(/^[\s，,、。]+|[\s，,、。]+$/g, '') || fallbackLabel)).slice(0, 36).join('');
}
