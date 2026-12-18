import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { deflateSync } from 'node:zlib';
import { FFMPEG_BIN, OUTPUTS_DIR } from './runtime.mjs';
import { interpolateStageAngle, interpolateStageVector, normalizeStage3DSpec, radians, stageCameraAt } from './stage3d-spec.mjs';

export const STAGE3D_OUTPUT_DIR = path.join(OUTPUTS_DIR, 'AgentGateway');
const sizes = {
  '16:9': [864, 480], '9:16': [480, 864], '3:4': [480, 640], '4:3': [640, 480],
  '1:1': [576, 576], '2:3': [480, 720], '3:2': [720, 480], '21:9': [1120, 480]
};
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, f) => [a[0] * f, a[1] * f, a[2] * f];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => mul(a, 1 / (Math.hypot(...a) || 1));
const light = unit([-1.2, 2.3, 1.15]);
const clay = [222, 221, 218];
const floor = [204, 204, 200];
const actorColors = [[238, 232, 222], [222, 232, 239], [231, 225, 237], [226, 235, 225]];
const nearClip = .10;
const transform = (position, yaw, scale = [1, 1, 1]) => {
  const c = Math.cos(radians(yaw)), s = Math.sin(radians(yaw));
  return ([x, y, z]) => add(position, [x * scale[0] * c + z * scale[2] * s, y * scale[1], z * scale[2] * c - x * scale[0] * s]);
};
function quad(mesh, a, b, c, d, color, ground = false) {
  mesh.push({ points: [a, b, c, d], normal: unit(cross(sub(b, a), sub(c, a))), color, ground });
}
function box(mesh, at, size, map, color = clay) {
  const [x, y, z] = mul(size, .5);
  const v = [[-x, -y, -z], [x, -y, -z], [x, y, -z], [-x, y, -z], [-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]]
    .map(point => map(add(at, point)));
  for (const [a, b, c, d] of [[1, 0, 3, 2], [4, 5, 6, 7], [0, 4, 7, 3], [5, 1, 2, 6], [3, 7, 6, 2], [0, 1, 5, 4]]) {
    quad(mesh, v[a], v[b], v[c], v[d], color);
  }
}
const propBoxes = {
  bed: [
    [[0, .27, 0], [1.02, .48, 2.08]], [[0, .56, 0], [1, .20, 2]], [[0, .57, -.99], [1.05, .84, .09]], [[0, .69, -.69], [.68, .10, .33]]
  ],
  desk: [
    [[0, .76, 0], [1.14, .09, .62]], [[-.48, .38, 0], [.12, .72, .51]], [[.48, .38, 0], [.12, .72, .51]], [[0, .60, -.24], [.92, .21, .07]]
  ],
  chair: [
    [[0, .46, 0], [.49, .09, .49]], [[0, .73, -.22], [.48, .48, .08]],
    ...[-.19, .19].flatMap(x => [-.19, .19].map(z => [[x, .22, z], [.07, .44, .07]]))
  ],
  door: [
    [[-.49, 1.05, 0], [.11, 2.1, .23]], [[.49, 1.05, 0], [.11, 2.1, .23]], [[0, 2.08, 0], [1.09, .16, .23]]
  ],
  window: [
    [[-.58, 1.55, 0], [.09, .96, .17]], [[.58, 1.55, 0], [.09, .96, .17]], [[0, 1.55, 0], [.065, .96, .13]],
    [[0, 1.09, 0], [1.24, .10, .19]], [[0, 2.01, 0], [1.24, .10, .19]]
  ],
  table: [
    [[0, .76, 0], [1.48, .09, .92]], ...[-.64, .64].flatMap(x => [-.36, .36].map(z => [[x, .37, z], [.10, .74, .10]]))
  ],
  sofa: [
    [[0, .25, 0], [2, .42, .86]], [[0, .60, -.35], [2, .60, .20]], [[-.92, .53, 0], [.16, .36, .84]],
    [[.92, .53, 0], [.16, .36, .84]], [[-.43, .48, .02], [.82, .14, .66]], [[.43, .48, .02], [.82, .14, .66]]
  ],
  wall: [[[0, 1.35, 0], [3.5, 2.7, .16]]],
  pillar: [[[0, 1.5, 0], [.56, 3, .56]], [[0, .10, 0], [.72, .20, .72]], [[0, 2.9, 0], [.72, .20, .72]]],
  bunk_bed: [
    [[0, .56, 0], [1, .23, 2]], [[0, 1.69, 0], [1, .23, 2]], [[.49, 1.93, -.22], [.08, .15, 1.38]],
    ...[-.48, .48].flatMap(x => [-.96, .96].map(z => [[x, 1.04, z], [.085, 2.08, .085]])),
    ...[.34, .67, 1, 1.33, 1.66].map(y => [[.52, y, .72], [.15, .06, .44]])
  ]
};

function sceneMesh(spec) {
  const mesh = [];
  const room = spec.scene === 'dorm_room' || spec.scene === 'classroom';
  const w = spec.scene === 'classroom' ? 6 : spec.scene === 'street' ? 11 : 4.8;
  const front = spec.scene === 'empty_stage' ? 3.5 : 6.5;
  const back = spec.scene === 'street' ? -10 : -4.4;
  const floorBack = spec.scene === 'studio' ? back + 1.35 : back;
  quad(mesh, [-w, 0, floorBack], [-w, 0, front], [w, 0, front], [w, 0, floorBack], floor, true);
  const map = transform([0, 0, 0], 0);
  if (room) {
    box(mesh, [0, 1.58, back], [w * 2, 3.16, .18], map);
    box(mesh, [-w, 1.58, (front + back) / 2], [.18, 3.16, front - back], map);
    box(mesh, [0, .07, back + .12], [w * 2, .14, .09], map, [188, 189, 187]);
    if (spec.scene === 'classroom') box(mesh, [0, 1.65, back + .14], [3.4, 1.18, .08], map, [170, 174, 174]);
  } else if (spec.scene === 'street') {
    box(mesh, [0, .04, -6.7], [21.8, .08, 2.1], map);
    for (let i = 0; i < 6; i++) {
      const height = 2.5 + (i * 17 % 7) * .43;
      box(mesh, [-9 + i * 3.4, height / 2, -8.7], [2.8, height, 1.9], map, [188 + i * 4, 190 + i * 4, 192 + i * 4]);
    }
  } else if (spec.scene === 'studio') {
    for (let i = 0; i < 10; i++) {
      const curve = j => { const angle = j * Math.PI / 20; return [1.35 * (1 - Math.cos(angle)), back + 1.35 * (1 - Math.sin(angle))]; };
      const [y, z] = curve(i), [nextY, nextZ] = curve(i + 1);
      quad(mesh, [-w, y, z], [w, y, z], [w, nextY, nextZ], [-w, nextY, nextZ], floor);
    }
    quad(mesh, [-w, 1.35, back], [w, 1.35, back], [w, 4.8, back], [-w, 4.8, back], floor);
  }
  for (const prop of spec.props) {
    const mapProp = transform(prop.position, prop.rotationY, prop.scale);
    for (const [center, size] of propBoxes[prop.kind]) box(mesh, center, size, mapProp);
  }
  return mesh;
}

function limb(mesh, start, end, width, map, color) {
  const y = unit(sub(end, start));
  const x = unit(cross(y, Math.abs(y[2]) > .9 ? [0, 1, 0] : [0, 0, 1]));
  const z = cross(x, y);
  const center = mul(add(start, end), .5);
  box(mesh, [0, 0, 0], [width, Math.hypot(...sub(end, start)) + width * .26, width * .92],
    point => map(add(center, add(mul(x, point[0]), add(mul(y, point[1]), mul(z, point[2]))))), color);
}
function actorRig(actor, t, seconds) {
  const travel = t * t * (3 - 2 * t);
  const position = interpolateStageVector(actor.position, actor.endPosition, travel);
  const size = actor.height / 1.72;
  const map = transform(position, interpolateStageAngle(actor.rotationY, actor.endRotationY, travel), [size, size, size]);
  const pose = actor.pose, lying = pose === 'lie_bed', floorSit = pose === 'sit_floor';
  const sitting = pose === 'sit_chair' || pose === 'sit_bed' || floorSit;
  const stride = pose === 'walk' ? Math.sin(t * seconds * 2 * Math.PI * 1.55) : 0;
  const tilt = pose === 'bend_over' ? 1 : pose === 'lean_table' ? .65 : lying ? -Math.PI / 2 : 0;
  const hip = [0, floorSit ? .16 : sitting ? .55 : lying ? .64 : .93 + .018 * Math.abs(stride), 0];
  const torso = ([x, y, z]) => add(hip, [x, y * Math.cos(tilt) - z * Math.sin(tilt), z * Math.cos(tilt) + y * Math.sin(tilt)]);
  const body = p => map(torso(p));
  const sides = [-1, 1].map(side => {
    const shoulder = torso([side * .205, .45, 0]);
    const raised = pose === 'raise_hand' && side === 1;
    const reaching = pose === 'lean_table';
    const elbow = torso([side * (raised ? .31 : .24), raised ? .68 : .20, reaching ? .18 : side * stride * .13]);
    const hand = torso([side * (raised ? .26 : .23), raised ? .91 : reaching || sitting ? .12 : -.04, reaching ? .42 : sitting ? .21 : side * stride * .25 + .05]);
    const thigh = add(hip, [side * .10, -.04, 0]);
    const step = side * stride;
    const knee = add(thigh, [0, lying || sitting ? -.03 : -.42, lying || sitting ? .40 : step * .22]);
    const ankle = add(knee, [floorSit ? -side * .12 : 0, lying || floorSit ? 0 : sitting ? -.40 : -.40 + .13 * Math.max(0, -step),
      lying ? .40 : floorSit ? -.19 : sitting ? .01 : step * .13 - .03]);
    return { shoulder, elbow, hand, thigh, knee, ankle };
  });
  return { map, body, sides };
}

export function actorOpenPoseJoints(actor, t, seconds) {
  const { map, body, sides: [right, left] } = actorRig(actor, t, seconds);
  return [
    body([0, .676, .129]), body([0, .50, 0]),
    ...[right.shoulder, right.elbow, right.hand, left.shoulder, left.elbow, left.hand,
      right.thigh, right.knee, right.ankle, left.thigh, left.knee, left.ankle].map(map),
    body([-.043, .716, .109]), body([.043, .716, .109]),
    body([-.115, .69, .006]), body([.115, .69, .006]),
  ];
}

function actorMesh(mesh, actor, t, seconds, index) {
  const { map, body, sides } = actorRig(actor, t, seconds);
  const color = actorColors[index % actorColors.length];
  box(mesh, [0, 0, 0], [.31, .20, .20], body, color);
  box(mesh, [0, .30, 0], [.39, .43, .23], body, color);
  box(mesh, [0, .55, 0], [.11, .13, .12], body, color);
  // A chamfered, low-poly head makes the turn readable without facial detail.
  const ring = (y, radius) => Array.from({ length: 8 }, (_, i) => body([Math.cos(i * Math.PI / 4) * radius, y, Math.sin(i * Math.PI / 4) * radius]));
  const rings = [ring(.58, .079), ring(.64, .12), ring(.76, .115), ring(.80, .069)];
  for (let row = 0; row < 3; row++) for (let i = 0; i < 8; i++) {
    const j = (i + 1) % 8;
    quad(mesh, rings[row][i], rings[row + 1][i], rings[row + 1][j], rings[row][j], color);
  }
  for (let i = 0; i < 4; i++) {
    const a = rings[3];
    quad(mesh, body([0, .80, 0]), a[(2 * i + 2) % 8], a[2 * i + 1], a[2 * i], color);
  }
  for (const { shoulder, elbow, hand, thigh, knee, ankle } of sides) {
    limb(mesh, shoulder, elbow, .111, map, color);
    limb(mesh, elbow, hand, .085, map, color);
    limb(mesh, thigh, knee, .142, map, color);
    limb(mesh, knee, ankle, .105, map, color);
    box(mesh, add(ankle, [0, -.025, .055]), [.115, .081, .195], map, color);
  }
}

function cameraProject(camera, width, height) {
  let forward = unit(sub(camera.lookAt, camera.position));
  if (!Math.hypot(...forward)) forward = [0, 0, -1];
  const right = unit(cross(forward, Math.abs(forward[1]) > .999 ? [0, 0, 1] : [0, 1, 0]));
  const up = cross(right, forward);
  const f = height / (2 * Math.tan(radians(camera.fov) / 2));
  const view = point => {
    const p = sub(point, camera.position);
    return [dot(p, right), dot(p, up), dot(p, forward)];
  };
  const project = ([x, y, z]) => [width / 2 + f * x / z, height / 2 - f * y / z, 1 / z];
  return { view, project };
}
function clipNear(points) {
  if (points.every(p => p[2] >= nearClip)) return points;
  const result = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    if (a[2] >= nearClip) result.push(a);
    if ((a[2] < nearClip) !== (b[2] < nearClip)) {
      const p = interpolateStageVector(a, b, (nearClip - a[2]) / (b[2] - a[2]));
      p[2] = nearClip;
      result.push(p);
    }
  }
  return result;
}

function rasterize(spec, staticMesh, t, width, height, rgb = null) {
  // The buffer stores reciprocal camera-space Z for perspective-correct interpolation.
  const zBuffer = new Float32Array(width * height);
  const ground = rgb && new Uint8Array(width * height);
  const camera = stageCameraAt(spec.camera, t);
  const { view, project } = cameraProject(camera, width, height);
  const moving = [];
  spec.actors.forEach((actor, i) => actorMesh(moving, actor, t, spec.duration, i));

  function face(points, color, isGround, shadow = false) {
    const projected = clipNear(points.map(view)).map(project);
    const a = projected[0];
    for (let k = 1; k < projected.length - 1; k++) {
      const b = projected[k], c = projected[k + 1];
      const abx = b[0] - a[0], aby = b[1] - a[1], acx = c[0] - a[0], acy = c[1] - a[1];
      const area = abx * acy - aby * acx;
      if (Math.abs(area) < 1e-6) continue;
      const minX = Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0]) - .5));
      const maxX = Math.min(width - 1, Math.floor(Math.max(a[0], b[0], c[0]) - .5));
      const minY = Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1]) - .5));
      const maxY = Math.min(height - 1, Math.floor(Math.max(a[1], b[1], c[1]) - .5));
      const du = acy / area, dv = -aby / area;
      const bu = b[2] - a[2], cv = c[2] - a[2];
      for (let y = minY; y <= maxY; y++) {
        const dy = y + .5 - a[1], dx = minX + .5 - a[0];
        let u = (acy * dx - acx * dy) / area, v = (abx * dy - aby * dx) / area;
        let i = y * width + minX;
        for (let x = minX; x <= maxX; x++, i++, u += du, v += dv) {
          if (u < -1e-7 || v < -1e-7 || u + v > 1.0000001) continue;
          if (shadow) {
            if (ground[i] !== 1) continue;
            ground[i] = 2;
            for (let channel = 0; channel < 3; channel++) rgb[3 * i + channel] *= .72;
            continue;
          }
          const z = a[2] + u * bu + v * cv;
          if (z <= zBuffer[i]) continue;
          zBuffer[i] = z;
          if (rgb) {
            ground[i] = isGround ? 1 : 0;
            rgb[3 * i] = color[0]; rgb[3 * i + 1] = color[1]; rgb[3 * i + 2] = color[2];
          }
        }
      }
    }
  }
  const mesh = [...staticMesh, ...moving];
  for (const { points, normal, color, ground: isGround } of mesh) {
    if (dot(normal, sub(camera.position, points[0])) <= 0) continue;
    const shade = .66 + .10 * Math.max(0, normal[1]) + .30 * Math.max(0, dot(normal, light));
    face(points, rgb && color.map(value => Math.min(255, value * shade)), isGround);
  }
  if (rgb) for (const { points, ground: isGround } of mesh) {
    if (isGround || !points.some(p => p[1] > .05)) continue;
    face(points.map(([x, y, z]) => [x - y * light[0] / light[1], 0, z - y * light[2] / light[1]]), null, false, true);
  }
  return zBuffer;
}

function depthRange(spec, geometry) {
  const samples = [];
  // One range for the entire take prevents brightness pumping during movement.
  for (let i = 0; i <= 8; i++) {
    const buffer = rasterize(spec, geometry, i / 8, 80, 48);
    for (const inverse of buffer) if (inverse > 0) samples.push(1 / inverse);
  }
  samples.sort((a, b) => a - b);
  const near = samples[Math.floor(samples.length * .02)] ?? 1;
  const far = samples[Math.floor(samples.length * .98)] ?? 18;
  return [near, Math.max(near + 1, far)];
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte;
});
function chunk(type, data) {
  const header = Buffer.alloc(8), checksum = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  header.write(type, 4, 'ascii');
  let crc = 0xffffffff;
  for (const part of [header.subarray(4), data]) for (const byte of part) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, data, checksum]);
}
function clayPng(spec, geometry, width, height) {
  const rgb = Buffer.allocUnsafe(3 * width * height);
  for (let y = 0; y < height; y++) {
    const row = rgb.subarray(y * width * 3, (y + 1) * width * 3);
    const base = 245 - Math.round(y * 38 / height);
    row.fill(Buffer.from([base - 4, base - 2, base]));
  }
  rasterize(spec, geometry, 0, width, height, rgb);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rowSize = 3 * width;
  const rows = Buffer.alloc((rowSize + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(rows, (rowSize + 1) * y + 1, rowSize * y, rowSize * (y + 1));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 3 })), chunk('IEND', Buffer.alloc(0))]);
}

async function encodeControlMp4({ pixels, pixelFormat, inputSize, outputSize, fps, file }) {
  const filters = outputSize ? ['-vf', 'scale=' + outputSize.join(':') + ':flags=bilinear'] : [];
  const child = spawn(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', pixelFormat,
    '-s', inputSize.join('x'), '-r', String(fps), '-i', 'pipe:0', ...filters,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '4', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', file],
  { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg control video encoding failed: ' + (stderr || code))));
  });
  const timeout = setTimeout(() => child.kill(), 30000);
  try { await Promise.all([finished, pipeline(pixels, child.stdin)]); }
  catch (error) {
    child.kill();
    await finished.catch(() => {});
    throw error;
  } finally { clearTimeout(timeout); }
}

function depthMp4(spec, geometry, width, height, frames, file) {
  const w = Math.min(432, width / 2), h = Math.min(432, height / 2);
  const [near, far] = depthRange(spec, geometry);
  async function* pixels() {
    for (let frame = 0; frame < frames; frame++) {
      const depth = rasterize(spec, geometry, frame / (frames - 1), w, h);
      const gray = Buffer.allocUnsafe(w * h);
      for (let i = 0; i < depth.length; i++) {
        gray[i] = depth[i] > 0 ? Math.round(20 + 230 * Math.max(0, Math.min(1, (far - 1 / depth[i]) / (far - near)))) : 0;
      }
      yield gray;
    }
  }
  return encodeControlMp4({ pixels: pixels(), pixelFormat: 'gray', inputSize: [w, h], outputSize: [width, height], fps: spec.fps, file });
}

// COCO-18 colors and the 17 body edges drawn by the ControlNet OpenPose annotator.
const openPoseColors = [
  [255, 0, 0], [255, 85, 0], [255, 170, 0], [255, 255, 0], [170, 255, 0], [85, 255, 0],
  [0, 255, 0], [0, 255, 85], [0, 255, 170], [0, 255, 255], [0, 170, 255], [0, 85, 255],
  [0, 0, 255], [85, 0, 255], [170, 0, 255], [255, 0, 255], [255, 0, 170], [255, 0, 85],
];
const openPoseEdges = [
  [1, 2], [1, 5], [2, 3], [3, 4], [5, 6], [6, 7], [1, 8], [8, 9], [9, 10],
  [1, 11], [11, 12], [12, 13], [1, 0], [0, 14], [14, 16], [0, 15], [15, 17],
];
const openPoseLimbColors = openPoseColors.map(color => color.map(channel => Math.round(channel * .6)));

export function openPoseFrame(spec, t, width, height) {
  const { view, project } = cameraProject(stageCameraAt(spec.camera, t), width, height);
  const lineWidth = Math.max(3, Math.round(height * .009));
  const shapes = [];
  for (const actor of spec.actors) {
    const joints = actorOpenPoseJoints(actor, t, spec.duration).map(point => {
      const viewed = view(point);
      return viewed[2] >= nearClip ? project(viewed) : null;
    });
    openPoseEdges.forEach(([i, j], index) => {
      if (joints[i] && joints[j]) shapes.push({ a: joints[i], b: joints[j], color: openPoseLimbColors[index], radius: lineWidth / 2 });
    });
    joints.forEach((a, i) => {
      if (a) shapes.push({ a, b: a, color: openPoseColors[i], radius: lineWidth * .75 });
    });
  }
  // Projected Z is reciprocal. Sort the primitives far to near, then resolve
  // crossings per pixel using perspective-correct depth along each limb.
  shapes.sort((p, q) => p.a[2] + p.b[2] - q.a[2] - q.b[2]);
  const rgb = Buffer.alloc(3 * width * height);
  const depth = new Float32Array(width * height);
  for (const { a, b, color, radius } of shapes) {
    const dx = b[0] - a[0], dy = b[1] - a[1], length2 = dx * dx + dy * dy;
    const margin = radius + .5;
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0]) - margin));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0]) + margin));
    const minY = Math.max(0, Math.floor(Math.min(a[1], b[1]) - margin));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1]) + margin));
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const px = x + .5 - a[0], py = y + .5 - a[1];
      const s = length2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / length2)) : 0;
      const coverage = Math.min(1, margin - Math.hypot(px - s * dx, py - s * dy));
      const index = y * width + x, z = a[2] + s * (b[2] - a[2]);
      if (coverage <= 0 || z < depth[index] - 1e-7) continue;
      depth[index] = z;
      for (let channel = 0; channel < 3; channel++) {
        const i = 3 * index + channel;
        rgb[i] = Math.round(rgb[i] + coverage * (color[channel] - rgb[i]));
      }
    }
  }
  return rgb;
}

function openPoseMp4(spec, width, height, frames, file) {
  async function* pixels() {
    for (let frame = 0; frame < frames; frame++) yield openPoseFrame(spec, frame / (frames - 1), width, height);
  }
  return encodeControlMp4({ pixels: pixels(), pixelFormat: 'rgb24', inputSize: [width, height], fps: spec.fps, file });
}

export async function bakeStage3DAssets({ spec: raw, index, outputDir = STAGE3D_OUTPUT_DIR, canvasId, nodeId, sourceScope = 'work', workspaceId = null }) {
  const spec = normalizeStage3DSpec(raw);
  const [width, height] = sizes[spec.aspectRatio];
  const frames = Math.round(spec.duration * spec.fps / 4) * 4 + 1;
  const geometry = sceneMesh(spec);
  const stamp = Date.now() + '_' + randomUUID();
  const stem = 'stage3d_' + String(nodeId ?? 'stage').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const preview = path.join(outputDir, stem + '_preview_' + stamp + '.png');
  const control = path.join(outputDir, stem + '_' + spec.controlMode + '_' + stamp + '.mp4');
  await fs.mkdir(outputDir, { recursive: true });
  const unregistered = new Set([preview, control]);
  try {
    await fs.writeFile(preview, clayPng(spec, geometry, width, height), { flag: 'wx' });
    if (spec.controlMode === 'depth') await depthMp4(spec, geometry, width, height, frames, control);
    else await openPoseMp4(spec, width, height, frames, control);
    // Check both paths before registering either asset.
    if (index.approved) await Promise.all([index.approved(preview), index.approved(control)]);
    const meta = { width, height, source_scope: sourceScope, source_workspace_id: workspaceId,
      workflow: 'stage3d', workflow_source: 'stage3d', prompt: 'Stage3D ' + (canvasId ?? '') + ' ' + spec.scene };
    const previewAssetId = await index.indexFile(preview, meta, 'stage3d');
    unregistered.delete(preview);
    const controlVideoAssetId = await index.indexFile(control, { ...meta, duration: spec.duration, duration_source: 'stage3d' }, 'stage3d');
    unregistered.delete(control);
    return { previewAssetId, controlVideoAssetId, width, height, frames, fps: spec.fps, spec };
  } finally {
    await Promise.all([...unregistered].map(file => fs.unlink(file).catch(() => {})));
  }
}
