import * as THREE from 'three';
import { stageAngleAt, stageCameraAt, stageEase, stageVectorAt, type Stage3DSpec, type StageVector } from './stage3dSpec';
export { WebGLRenderer } from 'three';

const clay = 0xdeddda;
const floor = 0xccccc8;
const actorColors = [0xeee8de, 0xdee8ef, 0xe7e1ed, 0xe2ebe1];
const radians = Math.PI / 180;
type Box = [StageVector, StageVector];
// The box dimensions and joint coordinates mirror AgentGateway/stage3d-renderer.mjs.
const propBoxes: Record<Stage3DSpec['props'][number]['kind'], Box[]> = {
  bed: [[[0,.27,0],[1.02,.48,2.08]], [[0,.56,0],[1,.20,2]], [[0,.57,-.99],[1.05,.84,.09]], [[0,.69,-.69],[.68,.10,.33]]],
  desk: [[[0,.76,0],[1.14,.09,.62]], [[-.48,.38,0],[.12,.72,.51]], [[.48,.38,0],[.12,.72,.51]], [[0,.60,-.24],[.92,.21,.07]]],
  chair: [[[0,.46,0],[.49,.09,.49]], [[0,.73,-.22],[.48,.48,.08]],
    ...[-.19,.19].flatMap(x => [-.19,.19].map((z): Box => [[x,.22,z],[.07,.44,.07]]))],
  door: [[[-.49,1.05,0],[.11,2.1,.23]], [[.49,1.05,0],[.11,2.1,.23]], [[0,2.08,0],[1.09,.16,.23]]],
  window: [[[-.58,1.55,0],[.09,.96,.17]], [[.58,1.55,0],[.09,.96,.17]], [[0,1.55,0],[.065,.96,.13]],
    [[0,1.09,0],[1.24,.10,.19]], [[0,2.01,0],[1.24,.10,.19]]],
  table: [[[0,.76,0],[1.48,.09,.92]], ...[-.64,.64].flatMap(x => [-.36,.36].map((z): Box => [[x,.37,z],[.10,.74,.10]]))],
  sofa: [[[0,.25,0],[2,.42,.86]], [[0,.60,-.35],[2,.60,.20]], [[-.92,.53,0],[.16,.36,.84]],
    [[.92,.53,0],[.16,.36,.84]], [[-.43,.48,.02],[.82,.14,.66]], [[.43,.48,.02],[.82,.14,.66]]],
  wall: [[[0,1.35,0],[3.5,2.7,.16]]],
  pillar: [[[0,1.5,0],[.56,3,.56]], [[0,.10,0],[.72,.20,.72]], [[0,2.9,0],[.72,.20,.72]]],
  bunk_bed: [[[0,.56,0],[1,.23,2]], [[0,1.69,0],[1,.23,2]], [[.49,1.93,-.22],[.08,.15,1.38]],
    ...[-.48,.48].flatMap(x => [-.96,.96].map((z): Box => [[x,1.04,z],[.085,2.08,.085]])),
    ...[.34,.67,1,1.33,1.66].map((y): Box => [[.52,y,.72],[.15,.06,.44]])],
};

const captureAspect: Record<Stage3DSpec['aspectRatio'], number> = {
  '16:9': 864 / 480, '9:16': 480 / 864, '3:4': 480 / 640, '4:3': 640 / 480,
  '1:1': 1, '2:3': 480 / 720, '3:2': 720 / 480, '21:9': 1120 / 480,
};
const add = ([x, y, z]: StageVector, [a, b, c]: StageVector): StageVector => [x + a, y + b, z + c];

export function createStageScene() {
  const scene = new THREE.Scene();
  const depthMaterial = new THREE.MeshDepthMaterial();
  const depthRange = { value: new THREE.Vector2(1, 22) };
  depthMaterial.onBeforeCompile = shader => {
    shader.uniforms.stageDepthRange = depthRange;
    shader.fragmentShader = 'uniform vec2 stageDepthRange;\n' + shader.fragmentShader.replace(
      'vec4( vec3( 1.0 - fragCoordZ ), opacity )',
      'vec4( vec3( 1.0 - smoothstep(stageDepthRange.x, stageDepthRange.y, perspectiveDepthToViewZ(fragCoordZ, 0.10, 160.0) * -1.0) ), opacity )',
    );
  };
  const camera = new THREE.PerspectiveCamera(43, 1, .10, 160);
  const materials = new Map<number, THREE.MeshLambertMaterial>();
  const geometries = new Set<THREE.BufferGeometry>();
  const cube = new THREE.BoxGeometry(1, 1, 1);
  const head = new THREE.SphereGeometry(1, 12, 8);
  const content = new THREE.Group();
  const sky = new THREE.Color(0xb9bec5);
  const black = new THREE.Color(0x000000);
  scene.add(content, new THREE.AmbientLight(0xffffff, 1.45));
  const light = new THREE.DirectionalLight(0xffffff, 1.65);
  light.position.set(-1.2, 2.3, 1.15);
  scene.add(light);

  function mesh(parent: THREE.Group, geometry: THREE.BufferGeometry, at: StageVector, size: StageVector, color: number) {
    let material = materials.get(color);
    if (!material) {
      material = new THREE.MeshLambertMaterial({ color });
      materials.set(color, material);
    }
    const object = new THREE.Mesh(geometry, material);
    object.position.set(...at);
    object.scale.set(...size);
    parent.add(object);
    return object;
  }
  function box(parent: THREE.Group, at: StageVector, size: StageVector, color = clay) {
    return mesh(parent, cube, at, size, color);
  }
  function quad(a: StageVector, b: StageVector, c: StageVector, d: StageVector) {
    const plane = new THREE.BufferGeometry();
    plane.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...d], 3));
    plane.setIndex([0, 1, 2, 0, 2, 3]);
    plane.computeVertexNormals();
    geometries.add(plane);
    mesh(content, plane, [0, 0, 0], [1, 1, 1], floor);
  }
  function environment(spec: Stage3DSpec) {
    const width = spec.scene === 'classroom' ? 6 : spec.scene === 'street' ? 11 : 4.8;
    const front = spec.scene === 'empty_stage' ? 3.5 : 6.5;
    const back = spec.scene === 'street' ? -10 : -4.4;
    const floorBack = spec.scene === 'studio' ? back + 1.35 : back;
    quad([-width, 0, floorBack], [-width, 0, front], [width, 0, front], [width, 0, floorBack]);
    if (spec.scene === 'studio') {
      const curve = (i: number) => {
        const a = i * Math.PI / 20;
        return [1.35 * (1 - Math.cos(a)), back + 1.35 * (1 - Math.sin(a))];
      };
      for (let i = 0; i < 10; i++) {
        const [y, z] = curve(i);
        const [nextY, nextZ] = curve(i + 1);
        quad([-width, y, z], [width, y, z], [width, nextY, nextZ], [-width, nextY, nextZ]);
      }
      quad([-width, 1.35, back], [width, 1.35, back], [width, 4.8, back], [-width, 4.8, back]);
    } else if (spec.scene === 'dorm_room' || spec.scene === 'classroom') {
      box(content, [0, 1.58, back], [width * 2, 3.16, .18]);
      box(content, [-width, 1.58, (front + back) / 2], [.18, 3.16, front - back]);
      box(content, [0, .07, back + .12], [width * 2, .14, .09], 0xbcbdbb);
      if (spec.scene === 'classroom') box(content, [0, 1.65, back + .14], [3.4, 1.18, .08], 0xaaaeae);
    } else if (spec.scene === 'street') {
      box(content, [0, .04, -6.7], [21.8, .08, 2.1]);
      for (let i = 0; i < 6; i++) {
        const height = 2.5 + (i * 17 % 7) * .43;
        box(content, [-9 + i * 3.4, height / 2, -8.7], [2.8, height, 1.9], 0xbcbec0 + i * 0x040404);
      }
    }
    for (const prop of spec.props) {
      const group = new THREE.Group();
      group.position.set(...prop.position);
      group.rotation.y = prop.rotationY * radians;
      group.scale.set(...prop.scale);
      content.add(group);
      for (const [at, size] of propBoxes[prop.kind]) box(group, at, size);
    }
  }

  const vertical = new THREE.Vector3(0, 1, 0);
  const axis = new THREE.Vector3();
  function limb(object: THREE.Mesh, start: StageVector, end: StageVector, width: number) {
    axis.set(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
    object.position.set(...stageVectorAt(start, end, .5));
    object.scale.set(width, axis.length() + width * .26, width * .92);
    object.quaternion.setFromUnitVectors(vertical, axis.normalize());
  }
  function createActor(actor: Stage3DSpec['actors'][number], index: number) {
    const root = new THREE.Group();
    const torso = new THREE.Group();
    const color = actorColors[index % actorColors.length];
    root.add(torso);
    content.add(root);
    root.scale.setScalar(actor.height / 1.72);
    box(torso, [0, 0, 0], [.31, .20, .20], color);
    box(torso, [0, .30, 0], [.39, .42, .22], color);
    box(torso, [0, .56, 0], [.12, .12, .12], color);
    mesh(torso, head, [0, .69, 0], [.117, .132, .112], color);
    const joints = [-1, 1].map(side => ({
      side, arm: box(torso, [0, 0, 0], [1, 1, 1], color), forearm: box(torso, [0, 0, 0], [1, 1, 1], color),
      thigh: box(root, [0, 0, 0], [1, 1, 1], color), calf: box(root, [0, 0, 0], [1, 1, 1], color),
      foot: box(root, [0, 0, 0], [.115, .081, .195], color),
    }));
    const pose = actor.pose;
    const lying = pose === 'lie_bed';
    const floorSit = pose === 'sit_floor';
    const sitting = floorSit || pose === 'sit_chair' || pose === 'sit_bed';
    torso.rotation.x = pose === 'bend_over' ? 1 : pose === 'lean_table' ? .65 : lying ? -Math.PI / 2 : 0;
    return (t: number, seconds: number) => {
      const travel = stageEase(t);
      root.position.set(...stageVectorAt(actor.position, actor.endPosition, travel));
      root.rotation.y = stageAngleAt(actor.rotationY, actor.endRotationY, travel) * radians;
      const stride = pose === 'walk' ? Math.sin(seconds * 2 * Math.PI * 1.55) : 0;
      const hip: StageVector = [0, floorSit ? .16 : sitting ? .55 : lying ? .64 : .93 + .018 * Math.abs(stride), 0];
      torso.position.set(...hip);
      for (const { side, arm, forearm, thigh, calf, foot } of joints) {
        const raised = pose === 'raise_hand' && side === 1;
        const reaching = pose === 'lean_table';
        const shoulder: StageVector = [side * .205, .45, 0];
        const elbow: StageVector = [side * (raised ? .31 : .24), raised ? .68 : .20, reaching ? .18 : side * stride * .13];
        const hand: StageVector = [side * (raised ? .26 : .23), raised ? .91 : reaching || sitting ? .12 : -.04,
          reaching ? .42 : sitting ? .21 : side * stride * .25 + .05];
        limb(arm, shoulder, elbow, .111);
        limb(forearm, elbow, hand, .085);
        const step = side * stride;
        const leg = add(hip, [side * .10, -.04, 0]);
        const knee = add(leg, [0, lying || sitting ? -.03 : -.42, lying || sitting ? .40 : step * .22]);
        const ankle = add(knee, [floorSit ? -side * .12 : 0, lying || floorSit ? 0 : sitting ? -.40 : -.40 + .13 * Math.max(0, -step),
          lying ? .40 : floorSit ? -.19 : sitting ? .01 : step * .13 - .03]);
        limb(thigh, leg, knee, .142);
        limb(calf, knee, ankle, .105);
        foot.position.set(...add(ankle, [0, -.025, .055]));
      }
    };
  }

  function clear() {
    content.clear();
    for (const geometry of geometries) geometry.dispose();
    geometries.clear();
  }
  let lastSpec: Stage3DSpec | undefined;
  let actors: ReturnType<typeof createActor>[] = [];
  return {
    scene, camera,
    update(spec: Stage3DSpec, seconds: number, depth: boolean) {
      if (!lastSpec || lastSpec.scene !== spec.scene || lastSpec.props !== spec.props || lastSpec.actors !== spec.actors) {
        clear();
        environment(spec);
        actors = spec.actors.map(createActor);
      }
      lastSpec = spec;
      const t = Math.min(1, Math.max(0, seconds / spec.duration));
      const shot = stageCameraAt(spec.camera, t);
      camera.position.set(...shot.position);
      const direction = new THREE.Vector3(...shot.lookAt).sub(camera.position);
      camera.up.set(0, 1, 0);
      if (!direction.lengthSq()) direction.z = -1;
      if (Math.abs(direction.clone().normalize().y) > .999) camera.up.set(0, 0, 1);
      camera.lookAt(direction.add(camera.position));
      camera.fov = shot.fov;
      camera.aspect = captureAspect[spec.aspectRatio];
      camera.updateProjectionMatrix();
      actors.forEach(actor => actor(t, seconds));
      scene.overrideMaterial = depth ? depthMaterial : null;
      scene.background = depth ? black : sky;
    },
    dispose() {
      clear();
      cube.dispose();
      head.dispose();
      depthMaterial.dispose();
      for (const material of materials.values()) material.dispose();
    },
  };
}
