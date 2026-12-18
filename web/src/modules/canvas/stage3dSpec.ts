export const STAGE_SCENES = {
  dorm_room: '宿舍', classroom: '教室', street: '街道', studio: '摄影棚', empty_stage: '空舞台',
} as const;
export const STAGE_POSES = {
  stand: '站立', sit_chair: '坐椅子', sit_floor: '坐地', sit_bed: '坐床', lie_bed: '躺床',
  walk: '行走', bend_over: '弯腰', raise_hand: '举手', lean_table: '靠桌',
} as const;
export const STAGE_PROPS = {
  bed: '床', bunk_bed: '双层床', desk: '书桌', chair: '椅子', door: '门', window: '窗',
  table: '桌子', sofa: '沙发', wall: '墙', pillar: '柱子',
} as const;
export const STAGE_PRESETS = {
  custom: '自定义', push_in: '推镜', pull_out: '拉镜', orbit_left: '左环绕', orbit_right: '右环绕',
  pan_left: '左摇', pan_right: '右摇', crane_up: '升格', static: '静止',
} as const;
export const STAGE_RATIOS = ['16:9', '9:16', '3:4', '1:1', '4:3', '2:3', '3:2', '21:9'] as const;
export const STAGE_DURATIONS = [3.5, 5, 7] as const;
export type StageVector = [number, number, number];
export interface StageActor {
  name: string;
  pose: keyof typeof STAGE_POSES;
  position: StageVector;
  endPosition: StageVector;
  rotationY: number;
  endRotationY: number;
  height: number;
}
export interface StageProp {
  kind: keyof typeof STAGE_PROPS;
  position: StageVector;
  rotationY: number;
  scale: StageVector;
}
export interface StageCamera {
  preset: keyof typeof STAGE_PRESETS;
  from: StageVector;
  to: StageVector;
  lookAtFrom: StageVector;
  lookAtTo: StageVector;
  focalLength?: number;
  fov: number;
  fovTo: number;
}
export interface Stage3DSpec {
  scene: keyof typeof STAGE_SCENES;
  actors: StageActor[];
  props: StageProp[];
  camera: StageCamera;
  controlMode?: 'pose' | 'depth';
  duration: typeof STAGE_DURATIONS[number];
  fps: number;
  aspectRatio: typeof STAGE_RATIOS[number];
}

const add = ([x, y, z]: StageVector, [a, b, c]: StageVector): StageVector => [x + a, y + b, z + c];
const subtract = ([x, y, z]: StageVector, [a, b, c]: StageVector): StageVector => [x - a, y - b, z - c];
const scale = ([x, y, z]: StageVector, s: number): StageVector => [x * s, y * s, z * s];
const aroundY = ([x, y, z]: StageVector, angle: number): StageVector =>
  [x * Math.cos(angle) + z * Math.sin(angle), y, z * Math.cos(angle) - x * Math.sin(angle)];
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const stageEase = (t: number) => t * t * (3 - 2 * t);
export const stageVectorAt = (a: StageVector, b: StageVector, t: number) => add(a, scale(subtract(b, a), t));
export const stageAngleAt = (a: number, b: number, t: number) => a + ((((b - a) % 360) + 540) % 360 - 180) * t;

// Keep camera interpolation and preset endpoints aligned with AgentGateway/stage3d-spec.mjs.
export function stageCameraFrom(camera: StageCamera, from: StageVector, preset = camera.preset): StageCamera {
  const lookAt = camera.lookAtFrom;
  const offset = subtract(from, lookAt);
  let to = from;
  let lookAtTo = lookAt;
  if (preset === 'custom' && camera.preset === 'custom') {
    to = add(camera.to, subtract(from, camera.from));
    lookAtTo = camera.lookAtTo;
  } else if (preset === 'push_in' || preset === 'pull_out') {
    to = add(lookAt, scale(offset, preset === 'push_in' ? .66 : 1.34));
  } else if (preset === 'orbit_left' || preset === 'orbit_right') {
    to = add(lookAt, aroundY(offset, preset === 'orbit_left' ? -.75 : .75));
  } else if (preset === 'pan_left' || preset === 'pan_right') {
    lookAtTo = subtract(from, aroundY(offset, preset === 'pan_left' ? .40 : -.40));
  } else if (preset === 'crane_up') {
    to = add(from, [0, 2.4, 0]);
    lookAtTo = add(lookAt, [0, .35, 0]);
  }
  const bounded = (point: StageVector): StageVector => [
    Math.max(-40, Math.min(40, point[0])), Math.max(-40, Math.min(40, point[1])), Math.max(-40, Math.min(40, point[2])),
  ];
  return { ...camera, preset, from: bounded(from), to: bounded(to), lookAtTo: bounded(lookAtTo),
    fovTo: preset === 'custom' ? camera.fovTo : camera.fov };
}

export function stageCameraAt(camera: StageCamera, t: number) {
  const smooth = stageEase(t);
  const lookAt = stageVectorAt(camera.lookAtFrom, camera.lookAtTo, smooth);
  let position = stageVectorAt(camera.from, camera.to, smooth);
  if (camera.preset === 'orbit_left' || camera.preset === 'orbit_right') {
    const a = subtract(camera.from, camera.lookAtFrom);
    const b = subtract(camera.to, camera.lookAtTo);
    const angle = stageAngleAt(Math.atan2(a[0], a[2]) * 180 / Math.PI, Math.atan2(b[0], b[2]) * 180 / Math.PI, smooth) * Math.PI / 180;
    const radius = lerp(Math.hypot(a[0], a[2]), Math.hypot(b[0], b[2]), smooth);
    position = add(lookAt, [radius * Math.sin(angle), lerp(a[1], b[1], smooth), radius * Math.cos(angle)]);
  }
  return { position, lookAt, fov: lerp(camera.fov, camera.fovTo, smooth) };
}

export const newStageActor = (index: number): StageActor => ({
  name: '角色 ' + (index + 1), pose: 'stand', position: [index * 1.25, 0, 0], endPosition: [index * 1.25, 0, 0],
  rotationY: 0, endRotationY: 0, height: 1.72,
});
export const newStageProp = (index: number): StageProp => ({
  kind: 'table', position: [index * 1.5, 0, 0], rotationY: 0, scale: [1, 1, 1],
});
export function defaultStage3DSpec(): Stage3DSpec {
  const from: StageVector = [4.5, 2.7, 6.5];
  const lookAt: StageVector = [0, 1, 0];
  return { scene: 'studio', controlMode: 'pose', actors: [newStageActor(0)], props: [], duration: 5, fps: 16, aspectRatio: '16:9',
    camera: stageCameraFrom({ preset: 'push_in', from, to: from, lookAtFrom: lookAt, lookAtTo: lookAt, fov: 43, fovTo: 43 }, from) };
}
