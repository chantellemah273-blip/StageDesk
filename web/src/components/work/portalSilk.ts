type Point = { x: number; y: number };
type Branch = { points: Point[]; delay: number; depth: number; hue: number };

const RIBBON_STEPS = 64;
const BRANCH_STEPS = 20;
const PULSE_STEPS = 14;
const RIBBON_BLEED = .12;
const RIBBON_SPAN = 1 + RIBBON_BLEED * 2;
const TAU = Math.PI * 2;
const HERO_RIBBONS = [3, 7, 12, 16, 18];
const PULSE_RIBBONS = [3, 5, 7, 9, 12, 14, 16, 18];
const palette = [
  { hue: 202, saturation: 32 },
  { hue: 211, saturation: 52 },
  { hue: 242, saturation: 33 },
];

function seededRandom(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function sampleCurve(points: Point[], progress: number, out: Point) {
  const index = clamp01(progress) * (points.length - 1);
  const whole = Math.floor(index);
  const start = points[whole], end = points[Math.min(whole + 1, points.length - 1)];
  out.x = start.x + (end.x - start.x) * (index - whole);
  out.y = start.y + (end.y - start.y) * (index - whole);
}

function branch(points: Branch[], origin: Point, angle: number, length: number, depth: number, delay: number, random = Math.random, maxDepth = 3) {
  let p = origin, heading = angle;
  const curve = [p], bend = (random() - .5) * (maxDepth === 3 ? .18 : .095);
  for (let i = 0; i < BRANCH_STEPS; i++) {
    heading += bend + Math.sin(i * .32 + angle) * .045;
    p = {
      x: p.x + Math.cos(heading) * length / BRANCH_STEPS,
      y: p.y + Math.sin(heading) * length / BRANCH_STEPS,
    };
    curve.push(p);
  }
  const tint = random();
  points.push({ points: curve, depth, delay, hue: tint < .2 ? 236 + tint * 60 : 196 + tint * 19 });
  if (depth >= maxDepth) return;
  for (let i = 0; i < 2; i++) {
    const at = (maxDepth === 3 ? 12 : 8) + Math.floor(random() * 9);
    const tangent = curve[at], before = curve[at - 1];
    branch(points, tangent, Math.atan2(tangent.y - before.y, tangent.x - before.x) + (i ? 1 : -1) * (.32 + random() * .7),
      length * (.45 + random() * .22), depth + 1, delay + at / BRANCH_STEPS * .38, random, maxDepth);
  }
}

/** Bounded, CSS-pixel canvas simulation. No React updates on the animation path. */
export function mountPortalSilk(canvas: HTMLCanvasElement, host: HTMLElement, busy: () => boolean) {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  const ctx = context;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const bursts: { born: number; branches: Branch[] }[] = [];
  const sparks: (Point & { born: number })[] = [];
  const ribbons = Array.from({ length: 19 }, (_, index) => ({
    hero: HERO_RIBBONS.includes(index),
    points: Array.from({ length: RIBBON_STEPS + 1 }, () => ({ x: 0, y: 0 })),
  }));
  const sculptures = [
    { x: .16, y: .24, mobileX: .09, mobileY: .12, angle: .10, length: .23, seed: 41 },
    { x: .84, y: .74, mobileX: .92, mobileY: .87, angle: Math.PI + .18, length: .25, seed: 128 },
    { x: .87, y: .18, mobileX: .88, mobileY: .09, angle: Math.PI - .19, length: .13, seed: 97 },
  ].map((sculpture, index) => {
    const branches: Branch[] = [];
    const random = seededRandom(sculpture.seed);
    branch(branches, { x: 0, y: 0 }, sculpture.angle, sculpture.length, 0, 0, random, index === 2 ? 1 : 2);
    branch(branches, { x: 0, y: 0 }, sculpture.angle - .48, sculpture.length * .66, 0, 0, random, 1);
    return { ...sculpture, branches };
  });
  const random = seededRandom(6731);
  const motes = Array.from({ length: 20 }, (_, index) => ({
    x: .05 + random() * .9,
    y: (index < 10 ? .08 : .68) + random() * .24,
    phase: random() * TAU,
    radius: .6 + random(),
  }));
  const pulseStart = { x: 0, y: 0 }, pulseEnd = { x: 0, y: 0 };
  const title = host.querySelector('h1'), status = host.querySelector('.portal-status-stack');
  let centerX = 0, centerY = 0, centerRadiusX = 1, centerRadiusY = 1;
  let fog: { gradient: CanvasGradient; x: number; y: number; radius: number }[] = [];
  let width = 1, height = 1, pixelRatio = 0, frame = 0, previous: number | undefined;
  let elapsed = 0, shuttleTime = 0, disposed = false;
  let reducedFade: ReturnType<typeof setTimeout> | undefined;
  let pointer = { x: 0, y: 0 }, smooth = { ...pointer }, pointerInside = false, pointerStrength = 0;

  function halo(x: number, y: number, radius: number, hue: number, alpha: number, lightness: number) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, `hsla(${hue},52%,${lightness}%,${alpha})`);
    gradient.addColorStop(.32, `hsla(${hue},48%,${lightness}%,${alpha * .35})`);
    gradient.addColorStop(1, 'transparent');
    return { gradient, x, y, radius };
  }
  function paintHalo({ gradient, x, y, radius }: ReturnType<typeof halo>) {
    ctx.fillStyle = gradient;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  const resize = () => {
    width = host.clientWidth; height = host.clientHeight;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * dpr), pixelHeight = Math.round(height * dpr);
    if (pixelRatio !== dpr || canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth; canvas.height = pixelHeight;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      pixelRatio = dpr;
    }
    const bounds = canvas.getBoundingClientRect();
    const titleBounds = title?.getBoundingClientRect(), statusBounds = status?.getBoundingClientRect();
    const left = titleBounds ? titleBounds.left - bounds.left : width * .32;
    const right = titleBounds ? titleBounds.right - bounds.left : width * .68;
    const top = titleBounds ? titleBounds.top - bounds.top : height * .36;
    const bottom = statusBounds ? statusBounds.bottom - bounds.top : height * .64;
    centerX = (left + right) / 2;
    centerY = (top + bottom) / 2;
    centerRadiusX = Math.max((right - left) * .76, width * .17, 100);
    centerRadiusY = Math.max((bottom - top) * .8, height * .13, 70);
    const spread = Math.max(1, Math.min(width, height * 1.45));
    fog = [
      halo(width * .24, height * .24, spread * .40, 241, .054, 68),
      halo(width * .79, height * .72, spread * .44, 201, .050, 65),
    ];
  };

  function centerDamp(x: number, y: number) {
    const dx = (x - centerX) / centerRadiusX, dy = (y - centerY) / centerRadiusY;
    const edge = clamp01((dx * dx + dy * dy - .64) / 1.45);
    return .40 + .60 * edge * edge * (3 - 2 * edge);
  }

  function drawRibbons(time: number, reduced: boolean) {
    for (const [index, { hero, points }] of ribbons.entries()) {
      const hue = index % 5 === 3 ? 236 : index % 2 ? 205 : 197;
      const baseline = (index + .5) / ribbons.length;
      let proximity = 0;
      ctx.beginPath();
      for (let step = 0; step <= RIBBON_STEPS; step++) {
        const u = step / RIBBON_STEPS;
        const x = (u * RIBBON_SPAN - RIBBON_BLEED) * width;
        const wave = Math.sin(u * (hero ? 5.1 : 5.8) + time + index * .51) * (hero ? .12 : .096)
          + Math.sin(u * 9.3 - time * .68 + index * .92) * .041;
        let y = height * (baseline + wave);
        if (!reduced && pointerStrength > .002) {
          const dx = x - smooth.x, dy = y - smooth.y;
          const pull = Math.exp(-(dx * dx + dy * dy) / 38000) * pointerStrength;
          proximity = Math.max(proximity, pull);
          y -= dy * pull * .29;
        }
        points[step].x = x;
        points[step].y = y;
        if (step === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      if (!hero) {
        ctx.strokeStyle = `hsla(${hue},34%,79%,${.045 + (index % 5) * .01 + proximity * .145})`;
        ctx.lineWidth = .55 + (index % 3) * .05 + proximity * .35;
        ctx.stroke();
        continue;
      }
      const breathe = .89 + Math.sin(time * 1.5 + index * .93) * .11 + proximity * .45;
      const glow = ctx.createLinearGradient(0, 0, Math.max(1, width), 0);
      const core = ctx.createLinearGradient(0, 0, Math.max(1, width), 0);
      for (let stop = 0; stop <= 12; stop++) {
        const u = stop / 12;
        const point = points[Math.round((u + RIBBON_BLEED) / RIBBON_SPAN * RIBBON_STEPS)];
        const fade = .07 + .93 * Math.pow(Math.sin(Math.PI * u), .75);
        const damp = centerDamp(point.x, point.y);
        glow.addColorStop(u, `hsla(${hue},52%,71%,${fade * breathe * damp * .064})`);
        core.addColorStop(u, `hsla(${hue},31%,89%,${fade * breathe * (.61 + damp * .39) * .31})`);
      }
      ctx.strokeStyle = glow; ctx.lineWidth = 4.8 + (index % 4) * .55; ctx.stroke();
      ctx.strokeStyle = core; ctx.lineWidth = 1.02 + (index % 4) * .11; ctx.stroke();
    }
  }

  function drawPulses(time: number, intensity: number) {
    // Butt caps keep adjacent gradients in the tail from adding bright dots at the joints.
    ctx.lineCap = 'butt';
    for (const [index, ribbon] of PULSE_RIBBONS.entries()) {
      const points = ribbons[ribbon].points;
      const { hue, saturation } = palette[index % palette.length];
      const length = .066 + (index % 4) * .014;
      const sweep = (.19 + index * .371 + time * (.046 + (index % 5) * .010)) % 1;
      const head = (sweep + RIBBON_BLEED) / RIBBON_SPAN;
      const edge = clamp01(Math.min(sweep, 1 - sweep) * 25);
      sampleCurve(points, head - length, pulseStart);
      for (let step = 1; step <= PULSE_STEPS; step++) {
        const u = step / PULSE_STEPS, progress = head - length * (1 - u);
        const from = progress - length / PULSE_STEPS;
        sampleCurve(points, progress, pulseEnd);
        if (progress > 0 && from < 1) {
          const alpha = (.08 + u * u * .64) * intensity * edge * centerDamp(pulseEnd.x, pulseEnd.y);
          ctx.beginPath(); ctx.moveTo(pulseStart.x, pulseStart.y);
          for (let knot = Math.floor(clamp01(from) * RIBBON_STEPS) + 1; knot < clamp01(progress) * RIBBON_STEPS; knot++) {
            ctx.lineTo(points[knot].x, points[knot].y);
          }
          ctx.lineTo(pulseEnd.x, pulseEnd.y);
          ctx.lineWidth = .42 + Math.sin(Math.PI * u) * 1.35 + u * .19;
          ctx.strokeStyle = `hsla(${hue},${saturation}%,${76 + 18 * u}%,${alpha})`;
          ctx.stroke();
        }
        pulseStart.x = pulseEnd.x; pulseStart.y = pulseEnd.y;
      }
      const { x, y } = pulseEnd;
      const alpha = intensity * edge * centerDamp(x, y);
      paintHalo(halo(x, y, 10 + index % 4, hue, alpha * .37, 87));
      ctx.fillStyle = `rgba(232,246,255,${alpha * .77})`;
      ctx.beginPath(); ctx.arc(x, y, .82, 0, TAU); ctx.fill();
    }
    ctx.lineCap = 'round';
  }

  function drawSculptures(time: number, reduced: boolean) {
    const narrow = width <= 620;
    const scale = Math.min(width, height) * (narrow ? .75 : 1);
    for (const [index, sculpture] of sculptures.entries()) {
      const x = width * (narrow ? sculpture.mobileX : sculpture.x);
      const y = height * (narrow ? sculpture.mobileY : sculpture.y);
      const dx = smooth.x - x, dy = smooth.y - y;
      const reach = Math.max(60, scale * .18);
      const magnet = reduced ? 0 : Math.exp(-(dx * dx + dy * dy) / (reach * reach)) * pointerStrength;
      const sway = Math.sin(time * .44 + index * 2.3);
      const breathe = .88 + .12 * sway + magnet * .45;
      const strength = (index === 2 ? .43 : 1) * breathe * centerDamp(x, y);
      const bendX = sway * scale * .019 + dx * magnet * .14, bendY = sway * scale * .011 + dy * magnet * .14;
      const main = sculpture.branches[0].points;
      const end = main[BRANCH_STEPS];
      const along = ctx.createLinearGradient(x, y, x + end.x * scale + 1, y + end.y * scale);
      along.addColorStop(0, `rgba(182,213,242,${strength * .16})`);
      along.addColorStop(.32, `rgba(205,228,251,${strength * .49})`);
      along.addColorStop(.73, `rgba(186,205,236,${strength * .32})`);
      along.addColorStop(1, `rgba(176,186,225,${strength * .13})`);
      for (const { points, depth, hue } of sculpture.branches) {
        ctx.beginPath();
        for (let step = 0; step <= BRANCH_STEPS; step++) {
          const point = points[step];
          const bend = (point.x * point.x + point.y * point.y) / (sculpture.length * sculpture.length);
          const px = x + point.x * scale + bendX * bend, py = y + point.y * scale + bendY * bend;
          if (step === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = `hsla(${hue},47%,73%,${strength * (.066 - depth * .014)})`;
        ctx.lineWidth = 4.4 - depth; ctx.stroke();
        ctx.strokeStyle = along; ctx.lineWidth = 1.08 - depth * .23; ctx.stroke();
      }
      const progress = (time * .105 + .32 + index * .29) % 1;
      sampleCurve(main, progress, pulseEnd);
      const bend = (pulseEnd.x * pulseEnd.x + pulseEnd.y * pulseEnd.y) / (sculpture.length * sculpture.length);
      const tipX = x + pulseEnd.x * scale + bendX * bend, tipY = y + pulseEnd.y * scale + bendY * bend;
      const alpha = Math.sin(Math.PI * progress) * strength * centerDamp(tipX, tipY);
      paintHalo(halo(tipX, tipY, 9, 205, alpha * .43, 88));
      ctx.fillStyle = `rgba(230,244,255,${alpha * .67})`;
      ctx.beginPath(); ctx.arc(tipX, tipY, .72, 0, TAU); ctx.fill();
    }
  }

  function drawMotes(time: number) {
    for (const mote of motes) {
      const x = width * mote.x + Math.sin(time * .36 + mote.phase) * 9;
      const y = height * mote.y + Math.cos(time * .27 + mote.phase) * 7;
      const alpha = (.09 + .14 * (.5 + .5 * Math.sin(time * .84 + mote.phase))) * centerDamp(x, y);
      ctx.fillStyle = `rgba(174,205,237,${alpha})`;
      ctx.beginPath(); ctx.arc(x, y, mote.radius, 0, TAU); ctx.fill();
    }
  }

  const draw = (now: number) => {
    frame = 0;
    if (disposed || document.hidden) return;
    const reduced = motion.matches, generating = busy();
    const dt = Math.min(48, Math.max(0, now - (previous ?? now)));
    previous = now;
    if (!reduced) {
      elapsed += dt / 1000;
      shuttleTime += dt / 1000 * (generating ? 1.4 : 1);
      const ease = 1 - Math.exp(-dt / 115);
      smooth.x += (pointer.x - smooth.x) * ease; smooth.y += (pointer.y - smooth.y) * ease;
      pointerStrength += ((pointerInside ? 1 : 0) - pointerStrength) * ease;
    }
    ctx.clearRect(0, 0, width, height); ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const glow of fog) paintHalo(glow);
    if (!reduced && pointerStrength > .002) {
      paintHalo(halo(smooth.x, smooth.y, 175, 208, pointerStrength * .038 * centerDamp(smooth.x, smooth.y), 72));
    }
    const time = reduced ? 0 : elapsed;
    drawMotes(time);
    drawRibbons(time * .11, reduced);
    drawPulses(reduced ? 0 : shuttleTime, generating ? 1.2 : 1);
    drawSculptures(time, reduced);
    for (let i = bursts.length - 1; i >= 0; i--) {
      const age = (now - bursts[i].born) / 1000;
      if (age > 4.5) { bursts.splice(i, 1); continue; }
      for (const b of bursts[i].branches) {
        const growth = reduced ? 1 : clamp01((age - b.delay) / .65);
        if (!growth) continue;
        const alpha = Math.min(1, (4.5 - age) / 2.2) * (1 - b.depth * .17);
        const end = growth * (b.points.length - 1), whole = Math.floor(end);
        const a = b.points[whole], z = b.points[Math.min(whole + 1, b.points.length - 1)];
        const tip = { x: a.x + (z.x - a.x) * (end - whole), y: a.y + (z.y - a.y) * (end - whole) };
        ctx.beginPath(); ctx.moveTo(b.points[0].x, b.points[0].y);
        for (let j = 1; j <= whole; j++) ctx.lineTo(b.points[j].x, b.points[j].y);
        ctx.lineTo(tip.x, tip.y);
        ctx.strokeStyle = `hsla(${b.hue},56%,72%,${alpha * .09})`; ctx.lineWidth = 6 - b.depth; ctx.stroke();
        ctx.strokeStyle = `hsla(${b.hue},49%,86%,${alpha * .8})`; ctx.lineWidth = .95 - b.depth * .18; ctx.stroke();
        if (growth < 1 && !reduced) {
          const glow = ctx.createRadialGradient(tip.x, tip.y, 0, tip.x, tip.y, 9);
          glow.addColorStop(0, `rgba(225,249,255,${alpha})`); glow.addColorStop(.2, `rgba(136,214,255,${alpha * .6})`); glow.addColorStop(1, 'transparent');
          ctx.fillStyle = glow; ctx.fillRect(tip.x - 9, tip.y - 9, 18, 18);
        }
      }
    }
    for (let i = reduced ? -1 : sparks.length - 1; i >= 0; i--) {
      const age = (now - sparks[i].born) / 900;
      if (age > 1) { sparks.splice(i, 1); continue; }
      ctx.fillStyle = `rgba(180,223,255,${(1 - age) * .45})`;
      ctx.beginPath(); ctx.arc(sparks[i].x, sparks[i].y - age * 12, 1 - age * .7, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    if (!reduced) frame = requestAnimationFrame(draw);
  };
  const restart = () => {
    cancelAnimationFrame(frame); clearTimeout(reducedFade);
    previous = undefined;
    const now = performance.now();
    draw(now);
    if (motion.matches && !document.hidden && bursts.length) {
      reducedFade = setTimeout(restart, Math.max(1, bursts[0].born + 4501 - now));
    }
  };
  const position = (e: PointerEvent) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const move = (e: PointerEvent) => {
    pointer = position(e);
    if (!pointerInside && pointerStrength < .05) smooth = { ...pointer };
    pointerInside = true;
    if (!motion.matches && (sparks.length === 0 || performance.now() - sparks[sparks.length - 1].born > 24)) {
      sparks.push({ ...pointer, born: performance.now() }); if (sparks.length > 40) sparks.shift();
    }
  };
  const down = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button,a,input,[role="dialog"]')) return;
    pointer = position(e); smooth = { ...pointer }; pointerInside = true; pointerStrength = 1;
    const branches: Branch[] = [];
    for (let i = 0; i < 5; i++) branch(branches, pointer, i * Math.PI * 2 / 5 + Math.random() * .8, Math.min(width, height) * (.16 + Math.random() * .15), 0, Math.random() * .1);
    bursts.push({ born: performance.now(), branches }); if (bursts.length > 8) bursts.shift();
    if (motion.matches) restart();
  };
  const leave = () => { pointerInside = false; };
  const release = (e: PointerEvent) => { if (e.pointerType === 'touch') leave(); };
  const observer = new ResizeObserver(() => { resize(); if (motion.matches) restart(); });
  observer.observe(host);
  if (title) observer.observe(title);
  if (status) observer.observe(status);
  host.addEventListener('pointermove', move); host.addEventListener('pointerdown', down); host.addEventListener('pointerleave', leave);
  host.addEventListener('pointerup', release); host.addEventListener('pointercancel', leave);
  motion.addEventListener('change', restart); document.addEventListener('visibilitychange', restart);
  resize(); restart();
  return () => {
    disposed = true; clearTimeout(reducedFade); cancelAnimationFrame(frame); observer.disconnect();
    host.removeEventListener('pointermove', move); host.removeEventListener('pointerdown', down); host.removeEventListener('pointerleave', leave);
    host.removeEventListener('pointerup', release); host.removeEventListener('pointercancel', leave);
    motion.removeEventListener('change', restart); document.removeEventListener('visibilitychange', restart);
  };
}
