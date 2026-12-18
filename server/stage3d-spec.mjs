export const STAGE3D_SCENES = Object.freeze(['dorm_room', 'classroom', 'street', 'studio', 'empty_stage']);
export const STAGE3D_ACTOR_POSES = Object.freeze(['stand', 'sit_chair', 'sit_floor', 'sit_bed', 'lie_bed', 'walk', 'bend_over', 'raise_hand', 'lean_table']);
export const STAGE3D_PROP_KINDS = Object.freeze(['bed', 'bunk_bed', 'desk', 'chair', 'door', 'window', 'table', 'sofa', 'wall', 'pillar']);
export const STAGE3D_CAMERA_PRESETS = Object.freeze(['custom', 'push_in', 'pull_out', 'orbit_left', 'orbit_right', 'pan_left', 'pan_right', 'crane_up', 'static']);
export const STAGE3D_RATIOS = Object.freeze(['16:9', '9:16', '3:4', '4:3', '1:1', '2:3', '3:2', '21:9']);
export const STAGE3D_DURATIONS = Object.freeze([3.5, 5, 7]);
export const STAGE3D_CONTROL_MODES = Object.freeze(['pose', 'depth']);
const controlModeAliases = [[/^(open_?pose|skeleton|骨骼)$/, 'pose'], [/^深度$/, 'depth']];
export const radians = degrees => degrees * Math.PI / 180;
// Match the V2 blocking workbench's 36 mm lens-to-FOV convention.
const fovFromLens = focalLength => 2 * Math.atan(18 / focalLength) * 180 / Math.PI;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const invalid = field => Object.assign(new Error('3D 舞台参数无效：' + field), { status: 400, code: 'INVALID_STAGE3D_SPEC' });
function record(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(field);
  return value;
}
function number(value, fallback, min, max, field) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw invalid(field);
  return clamp(value, min, max);
}
function choice(value, fallback, options, field) {
  if (value === undefined) return fallback;
  if (!options.includes(value)) throw invalid(field);
  return value;
}
function vector(value, fallback, field, min = -40, max = 40) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.length !== 3 || ![...value].every(Number.isFinite)) throw invalid(field);
  return value.map(n => clamp(n, min, max));
}
function list(value, field, limit) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid(field);
  return Array.from(value.slice(0, limit));
}
function name(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw invalid(field);
  return value.trim().slice(0, 64) || fallback;
}
const aroundY = ([x, y, z], angle) => [x * Math.cos(angle) + z * Math.sin(angle), y, z * Math.cos(angle) - x * Math.sin(angle)];
const subtract = (a, b) => a.map((value, i) => value - b[i]);
const add = (a, b) => a.map((value, i) => value + b[i]);
const lerp = (a, b, t) => a + (b - a) * t;
export const interpolateStageVector = (a, b, t) => a.map((value, i) => lerp(value, b[i], t));
export const interpolateStageAngle = (a, b, t) => a + ((((b - a) % 360) + 540) % 360 - 180) * t;

function presetEnd(preset, from, lookAt) {
  const offset = subtract(from, lookAt);
  switch (preset) {
    case 'push_in': return [add(lookAt, offset.map(n => n * .66)), lookAt];
    case 'pull_out': return [add(lookAt, offset.map(n => n * 1.34)), lookAt];
    case 'orbit_left': return [add(lookAt, aroundY(offset, -.75)), lookAt];
    case 'orbit_right': return [add(lookAt, aroundY(offset, .75)), lookAt];
    case 'pan_left': return [from, subtract(from, aroundY(offset, .40))];
    case 'pan_right': return [from, subtract(from, aroundY(offset, -.40))];
    case 'crane_up': return [add(from, [0, 2.4, 0]), add(lookAt, [0, .35, 0])];
    default: return [from, lookAt];
  }
}

export function defaultStage3DSpec(overrides = {}) {
  return normalizeStage3DSpec(overrides);
}

export function normalizeStage3DSpec(raw = {}) {
  record(raw, 'stage3dSpec');
  const duration = number(raw.duration, 5, 3.5, 7, 'duration');
  const camera = raw.camera === undefined ? {} : record(raw.camera, 'camera');
  const preset = choice(camera.preset, 'custom', STAGE3D_CAMERA_PRESETS, 'camera.preset');
  const from = vector(camera.from, [4.5, 2.7, 6.5], 'camera.from');
  const lookAtFrom = vector(camera.lookAtFrom, [0, 1, 0], 'camera.lookAtFrom');
  const [autoTo, autoLookAt] = camera.to === undefined ? presetEnd(preset, from, lookAtFrom) : [from, lookAtFrom];
  const focalLength = number(camera.focalLength, undefined, 12, 200, 'camera.focalLength');
  const fov = number(camera.fov, focalLength === undefined ? 43 : clamp(fovFromLens(focalLength), 20, 90), 20, 90, 'camera.fov');
  return {
    scene: choice(raw.scene, 'studio', STAGE3D_SCENES, 'scene'),
    controlMode: choice(
      controlModeAliases.find(([pattern]) => pattern.test(String(raw.controlMode).trim().toLowerCase()))?.[1]
        ?? (typeof raw.controlMode === 'string' ? raw.controlMode.trim().toLowerCase() : raw.controlMode),
      'pose', STAGE3D_CONTROL_MODES, 'controlMode'
    ),
    actors: list(raw.actors, 'actors', 8).map((entry, i) => {
      const actor = record(entry, 'actors[' + i + ']');
      const position = vector(actor.position, [i * 1.25, 0, 0], 'actor.position');
      const rotationY = number(actor.rotationY, 0, -360, 360, 'actor.rotationY');
      return {
        name: name(actor.name, '角色 ' + (i + 1), 'actor.name'),
        pose: choice(actor.pose, 'stand', STAGE3D_ACTOR_POSES, 'actor.pose'),
        position, endPosition: vector(actor.endPosition, position, 'actor.endPosition'),
        rotationY, endRotationY: number(actor.endRotationY, rotationY, -360, 360, 'actor.endRotationY'),
        height: number(actor.height, 1.72, .65, 2.5, 'actor.height')
      };
    }),
    props: list(raw.props, 'props', 24).map((entry, i) => {
      const prop = record(entry, 'props[' + i + ']');
      return {
        kind: choice(prop.kind, 'table', STAGE3D_PROP_KINDS, 'prop.kind'),
        position: vector(prop.position, [i * 1.5, 0, 0], 'prop.position'),
        rotationY: number(prop.rotationY, 0, -360, 360, 'prop.rotationY'),
        scale: vector(prop.scale, [1, 1, 1], 'prop.scale', .15, 5)
      };
    }),
    camera: {
      preset, from, to: vector(camera.to === undefined ? autoTo : camera.to, from, 'camera.to'),
      lookAtFrom, lookAtTo: vector(camera.lookAtTo === undefined ? autoLookAt : camera.lookAtTo, lookAtFrom, 'camera.lookAtTo'),
      ...(focalLength === undefined ? {} : { focalLength }),
      fov, fovTo: number(camera.fovTo, fov, 20, 90, 'camera.fovTo')
    },
    duration: STAGE3D_DURATIONS.reduce((closest, option) => Math.abs(option - duration) < Math.abs(closest - duration) ? option : closest, 5),
    fps: Math.round(number(raw.fps, 16, 8, 30, 'fps')),
    aspectRatio: choice(raw.aspectRatio === undefined ? raw.aspect_ratio : raw.aspectRatio, '16:9', STAGE3D_RATIOS, 'aspectRatio')
  };
}

const sceneAliases = [
  [/street|road|city|alley|rooftop|outdoor|雪|街|城|天台|室外|桥/, 'street'],
  [/class|school|教室/, 'classroom'],
  [/dorm|bed|room|宿舍|卧室/, 'dorm_room']
];
const poseAliases = [
  [/run|stride|move|step|走|跑/, 'walk'],
  [/sit|seat|坐/, 'sit_chair'],
  [/lie|sleep|躺/, 'lie_bed'],
  [/hand|wave|sword|point|抬|举|挥/, 'raise_hand'],
  [/lean|desk|靠/, 'lean_table'],
  [/bend|bow|弯/, 'bend_over']
];
const propAliases = [[/couch/, 'sofa'], [/column/, 'pillar'], [/gate/, 'door'], [/glass/, 'window']];
const cameraAliases = [
  [/zoom_in|dolly_in|push/, 'push_in'],
  [/zoom_out|dolly_out|pull/, 'pull_out'],
  [/orbit|circle|arc/, 'orbit_right'],
  [/pan/, 'pan_right'],
  [/crane|tilt_up|boom_up/, 'crane_up'],
  [/still|fixed|lock/, 'static']
];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function finiteNumber(value) {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(parsed) ? parsed : undefined;
}
function partialVector(value, fallback) {
  return Array.isArray(value) ? fallback.map((component, i) => finiteNumber(value[i]) ?? component) : undefined;
}

// AI plans may supply partial specs. Keep the persisted spec and manual API on the strict schema.
export function coerceStage3DSpec(raw, defaults = {}) {
  const warnings = [];
  const fields = (value, field) => {
    if (isRecord(value)) return value;
    if (value !== undefined) warnings.push(`${field} 格式无效，已使用默认值`);
    return {};
  };
  const entries = (value, field, limit) => {
    if (Array.isArray(value)) return value.slice(0, limit);
    if (value !== undefined) warnings.push(`${field} 格式无效，已跳过`);
    return [];
  };
  function alias(value, options, aliases, fallback, field) {
    if (value === undefined && fallback !== undefined) return fallback;
    const key = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
    if (options.includes(key)) return key;
    const mapped = aliases.find(([pattern]) => pattern.test(key))?.[1] ?? fallback;
    warnings.push(mapped ? `${field} 已归一为 ${mapped}` : `${field} 无法识别，已跳过`);
    return mapped;
  }

  const input = fields(raw, 'stage3d_spec');
  const scene = alias(input.scene, STAGE3D_SCENES, sceneAliases, 'studio', 'scene');
  const actors = entries(input.actors, 'actors', 8).flatMap((actor, i) => {
    if (!isRecord(actor)) { warnings.push(`actors[${i}] 格式无效，已跳过`); return []; }
    const position = vector(partialVector(actor.position, [i * 1.25, 0, 0]), [i * 1.25, 0, 0], 'actor.position');
    return [{
      name: typeof actor.name === 'string' ? actor.name : undefined,
      pose: alias(actor.pose, STAGE3D_ACTOR_POSES, poseAliases, 'stand', `actors[${i}].pose`),
      position, endPosition: partialVector(actor.endPosition, position),
      rotationY: finiteNumber(actor.rotationY), endRotationY: finiteNumber(actor.endRotationY), height: finiteNumber(actor.height)
    }];
  });
  const props = entries(input.props, 'props', 24).flatMap((prop, i) => {
    const kind = alias(prop?.kind, STAGE3D_PROP_KINDS, propAliases, undefined, `props[${i}].kind`);
    if (!kind) return [];
    return [{ kind, position: partialVector(prop.position, [i * 1.5, 0, 0]), rotationY: finiteNumber(prop.rotationY),
      scale: partialVector(prop.scale, [1, 1, 1]) }];
  });

  const camera = fields(input.camera, 'camera');
  const preset = alias(camera.preset, STAGE3D_CAMERA_PRESETS, cameraAliases, 'custom', 'camera.preset');
  const defaultFrom = [4.5, 2.7, 6.5], defaultLookAt = [0, 1, 0];
  const from = vector(partialVector(camera.from, defaultFrom), defaultFrom, 'camera.from');
  const lookAtFrom = vector(partialVector(camera.lookAtFrom, defaultLookAt), defaultLookAt, 'camera.lookAtFrom');
  const [autoTo, autoLookAt] = presetEnd(preset, from, lookAtFrom);
  const to = partialVector(camera.to, autoTo);
  const lookAtTo = partialVector(camera.lookAtTo, to ? lookAtFrom : autoLookAt);
  const rawRatio = input.aspectRatio ?? input.aspect_ratio;
  const inputRatio = typeof rawRatio === 'string' ? rawRatio.trim() : rawRatio;
  const fallbackRatio = defaults.aspectRatio ?? defaults.aspect_ratio;
  const defaultRatio = typeof fallbackRatio === 'string' ? fallbackRatio.trim() : fallbackRatio;
  const aspectRatio = STAGE3D_RATIOS.includes(inputRatio) ? inputRatio
    : STAGE3D_RATIOS.includes(defaultRatio) ? defaultRatio : '16:9';
  if (inputRatio !== undefined && inputRatio !== aspectRatio) warnings.push(`aspectRatio 已归一为 ${aspectRatio}`);

  const spec = normalizeStage3DSpec({
    scene, actors, props, aspectRatio,
    controlMode: alias(input.controlMode ?? input.control_mode, STAGE3D_CONTROL_MODES, controlModeAliases, 'pose', 'controlMode'),
    duration: finiteNumber(input.duration) ?? finiteNumber(defaults.duration), fps: finiteNumber(input.fps),
    camera: { preset, from, to, lookAtFrom, lookAtTo, fov: finiteNumber(camera.fov), fovTo: finiteNumber(camera.fovTo),
      focalLength: finiteNumber(camera.focalLength) }
  });
  return { spec, warnings };
}

export function stageCameraAt(camera, t) {
  const smooth = t * t * (3 - 2 * t);
  const lookAt = interpolateStageVector(camera.lookAtFrom, camera.lookAtTo, smooth);
  let position = interpolateStageVector(camera.from, camera.to, smooth);
  if (camera.preset === 'orbit_left' || camera.preset === 'orbit_right') {
    const a = subtract(camera.from, camera.lookAtFrom), b = subtract(camera.to, camera.lookAtTo);
    const angle = radians(interpolateStageAngle(Math.atan2(a[0], a[2]) * 180 / Math.PI, Math.atan2(b[0], b[2]) * 180 / Math.PI, smooth));
    const radius = lerp(Math.hypot(a[0], a[2]), Math.hypot(b[0], b[2]), smooth);
    position = add(lookAt, [radius * Math.sin(angle), lerp(a[1], b[1], smooth), radius * Math.cos(angle)]);
  }
  return { position, lookAt, fov: lerp(camera.fov, camera.fovTo, smooth) };
}

const draftProps = {
  'single-bed': 'bed', 'loft-bed-desk': 'bunk_bed', 'classroom-desk': 'desk', 'dorm-chair': 'chair',
  lectern: 'desk', 'cafeteria-window': 'window', 'cafeteria-table': 'table', 'podcast-table': 'table',
  'coffee-table': 'table', armchair: 'chair', 'sofa-coffee': 'sofa', 'multimedia-board': 'wall',
  'bed-curtain': 'wall', 'chain-fence': 'wall', 'campus-gate': 'door', 'soccer-goal': 'door'
};
const draftPoses = {
  'sit-down': 'sit_floor', 'stand-up': 'stand', 'bend-over': 'bend_over', 'raise-hand': 'raise_hand',
  'sit-on-chair': 'sit_chair', 'lean-on-table': 'lean_table', 'lie-down': 'lie_bed', 'turn-over': 'lie_bed',
  'get-out-of-bed': 'stand', 'sit-up-in-bed': 'sit_bed', 'climb-upper-bunk': 'sit_bed', 'climb-down-upper-bunk': 'stand',
  seated_on_floor: 'sit_floor', seated_on_chair: 'sit_chair', seated_on_bed: 'sit_bed', lying_on_bed: 'lie_bed'
};
function draftValue(clip, property, projectTime, fallback) {
  const time = projectTime - (clip.startMs ?? 0);
  const keys = (clip.keyframes ?? []).filter(key => key.property === property).sort((a, b) => a.timeMs - b.timeMs);
  if (!keys.length) return fallback;
  const upper = keys.findIndex(key => key.timeMs > time);
  if (upper === 0) return keys[0].value;
  if (upper < 0) return keys.at(-1).value;
  const a = keys[upper - 1], b = keys[upper];
  const ratio = (time - a.timeMs) / (b.timeMs - a.timeMs);
  const mix = (clip.camera?.interpolation ?? b.interpolation) === 'smooth' ? ratio * ratio * (3 - 2 * ratio) : ratio;
  if (property === 'rotation') return a.value.map((value, i) => interpolateStageAngle(value, b.value[i], mix));
  return Array.isArray(a.value) ? interpolateStageVector(a.value, b.value, mix) : lerp(a.value, b.value, mix);
}

export function convertBlockingWorkbenchDraft(draftJson) {
  try {
    const draft = record(typeof draftJson === 'string' ? JSON.parse(draftJson) : draftJson, 'project.json');
    if (draft.schemaVersion !== 2 || !Array.isArray(draft.timeline?.tracks)) throw invalid('project.json schemaVersion 2');
    const clips = draft.timeline.tracks.filter(track => track.visible !== false)
      .flatMap(track => track.clips).filter(clip => clip.visible !== false);
    const playhead = draft.editor?.playheadMs ?? 0;
    const active = (clip, at) => (clip.startMs ?? 0) <= at && (clip.startMs ?? 0) + clip.durationMs > at;
    const cameras = clips.filter(clip => clip.assetType === 'camera');
    const camera = cameras.find(clip => active(clip, playhead)) ?? cameras[0];
    const start = camera?.startMs ?? playhead, end = start + (camera?.durationMs ?? 5000);
    const scenes = clips.filter(clip => clip.assetType === 'scene');
    const scene = scenes.find(clip => active(clip, start)) ?? scenes[0];
    const sceneLabel = String(scene?.assetId ?? '') + ' ' + String(scene?.label ?? '');
    const sceneKind = /dorm|宿舍/i.test(sceneLabel) ? 'dorm_room' : /classroom|教室/i.test(sceneLabel) ? 'classroom'
      : scene?.scene?.spaceType === 'outdoor' ? 'street' : scene ? 'studio' : 'empty_stage';
    const position = (clip, time) => draftValue(clip, 'position', time, clip.transform?.position ?? [0, 0, 0]);
    const rotation = (clip, time) => draftValue(clip, 'rotation', time, clip.transform?.rotation ?? [0, 0, 0]);
    function cameraPoint(time) {
      const from = position(camera, time);
      const [pitch, yaw] = rotation(camera, time).map(radians);
      const lookAt = add(from, [-5 * Math.cos(pitch) * Math.sin(yaw), 5 * Math.sin(pitch), -5 * Math.cos(pitch) * Math.cos(yaw)]);
      const focalLength = draftValue(camera, 'focalLength', time, camera.camera?.focalLength ?? 50);
      return { from, lookAt, focalLength, fov: fovFromLens(focalLength) };
    }
    const from = camera && cameraPoint(start), to = camera && cameraPoint(end);
    return normalizeStage3DSpec({
      scene: sceneKind, duration: (end - start) / 1000,
      ...(camera ? { camera: { from: from.from, to: to.from, lookAtFrom: from.lookAt, lookAtTo: to.lookAt,
        focalLength: from.focalLength, fov: from.fov, fovTo: to.fov } } : {}),
      actors: clips.filter(clip => clip.assetType === 'actor' && active(clip, start) && (!clip.sceneClipId || clip.sceneClipId === scene?.id))
        .slice(0, 8).map(clip => {
          const a = position(clip, start), b = position(clip, end);
          const action = (clip.actions ?? []).filter(item => start - clip.startMs < item.localStartMs + item.durationMs
            && item.localStartMs < end - clip.startMs).sort((left, right) => left.localStartMs - right.localStartMs)[0];
          const pose = action ? draftPoses[action.actionType] ?? draftPoses[action.endPose] : undefined;
          return { name: clip.actor?.name ?? clip.label, position: a, endPosition: b, rotationY: rotation(clip, start)[1],
            endRotationY: rotation(clip, end)[1], height: clip.actor?.height,
            pose: pose ?? (Math.hypot(...subtract(a, b)) > .15 ? 'walk' : 'stand') };
        }),
      props: clips.filter(clip => clip.assetType === 'prop' && active(clip, start))
        .map(clip => ({ kind: draftProps[clip.prop?.propType] ?? (STAGE3D_PROP_KINDS.includes(clip.prop?.propType) ? clip.prop.propType : undefined),
          position: position(clip, start), rotationY: rotation(clip, start)[1], scale: clip.transform?.scale }))
        .filter(prop => prop.kind).slice(0, 24)
    });
  } catch (error) {
    if (error.code === 'INVALID_STAGE3D_SPEC') throw error;
    throw invalid('project.json');
  }
}
