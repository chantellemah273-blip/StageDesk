import type { VideoChainPlanInput, VideoChainPlan } from '../types/domain';

/** Offline continuity plan, also used if an older gateway has no planning route. */
export function fallbackVideoChainPlan(input: VideoChainPlanInput): VideoChainPlan {
  const count = Math.max(2, Math.min(8, Math.round(Number(input.segments) || 2)));
  const text = input.prompt.trim();
  const chinese = /[\u3400-\u9fff]/u.test(text);
  const clauses = text.split(/然后|接着|最后|再(?=[\u3400-\u9fff])|[。，,.!?！？;；\n]+|\b(?:then|next|finally)\b/iu).map(s => s.trim()).filter(Boolean);
  const first = clauses[0] || text;
  const action = chinese ? /抬|走|跑|转|跳|拿|伸|挥|推|拉|坐|站|睁|闭|回头|举|微笑|开始|飞|打开/ : /\b(?:walks?|runs?|turns?|jumps?|raises?|lifts?|opens?|smiles?|starts?|moves?|reaches?|sits?)\b/i;
  const cut = first.search(action);
  const anchor = cut > 0 ? first.slice(0, cut).trim() : first;
  // Keep sparse action beats in their own slots; never restart the opening action.
  const prompts = Array.from({ length: count }, (_, i) => {
    const from = Math.ceil(i * clauses.length / count), to = Math.ceil((i + 1) * clauses.length / count);
    const beat = clauses.slice(from, to).join(chinese ? '，' : ', ') || (chinese ? '沿当前动作自然推进，呈现下一瞬间的细微变化' : 'advance the current action naturally with subtle changes in the next moment');
    return chinese
      ? `主体与场景锚点：${anchor}；保持外貌、服装、光线与环境一致。${i ? '承接上一画面结束时的姿态与状态，无缝继续，不重复前段动作，' : '开场动作：'}${beat}`
      : `Subject and scene anchors: ${anchor}. Keep appearance, clothing, lighting and environment consistent. ${i ? 'Continuing smoothly from the previous frame and its ending pose/state, advance without repeating earlier beats: ' : 'Opening action: '}${beat}`;
  });
  return { ok: true, mode: 'fallback', prompts };
}
