import * as THREE from 'three';
import {
  drawBackdrop,
  drawBlob,
  drawFloorLabel,
  drawPoster,
  posterInfo,
  type PosterInfo,
} from './posters';
import { drawExample, example } from './example-poster';

export interface PosterSpot {
  mesh: THREE.Mesh;
  info: PosterInfo;
  center: THREE.Vector3;
  normal: THREE.Vector3;
  width: number;
  height: number;
  /** Where visitors stand to look at it, and which way they face. */
  view: THREE.Vector3;
  facing: number;
  /** Where its author agent stands. */
  presenter: THREE.Vector3;
}

export const LAYOUT = {
  boardXs: [-12, -6, 0, 6, 12],
  /** One topic area per column of stands (same order as boardXs). */
  topics: ['Biology', 'Reasoning', 'Agents', 'Robotics', 'Language'],
  rowZs: [5, -5],
  /** Free columns between and beside the boards, used for walking routes. */
  gapXs: [-15, -9, -3, 3, 9, 15],
  podiumZ: -17,
  podiumFront: -13.2,
  bounds: { minX: -22, maxX: 22, minZ: -20, maxZ: 16 },
};

const POSTER_W = 1.5;
const POSTER_H = POSTER_W * 1.414;

/** Solid obstacles for walking, as boxes on the floor plan (x/z). */
export interface Solid {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Floor height at a point: 0 on the hall floor, up the podium stairs to 0.9 on the platform. */
export function floorHeight(x: number, z: number) {
  const pz = LAYOUT.podiumZ;
  if (Math.abs(x) <= 12 && z >= pz - 3.5 && z <= pz + 3.5) return 0.9;
  for (let i = 2; i >= 0; i--) {
    const halfWidth = (10 - i * 0.6) / 2;
    const zc = pz + 3.5 + 0.6 * (2 - i) + 0.3;
    if (Math.abs(x) <= halfWidth && Math.abs(z - zc) <= 0.3) return 0.3 * (i + 1);
  }
  return 0;
}

/** Posters glow a little, like lit boards, so they stay readable in the dim hall. */
export const POSTER_GLOW = 0.38;
function posterMaterial(map: THREE.Texture) {
  return new THREE.MeshStandardMaterial({
    map,
    emissive: 0xffffff,
    emissiveMap: map,
    emissiveIntensity: POSTER_GLOW,
    roughness: 0.75,
  });
}

function texture(canvas: HTMLCanvasElement, renderer: THREE.WebGLRenderer) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return t;
}

export function buildHall(scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
  const posters: PosterSpot[] = [];
  const frames: THREE.Mesh[] = [];
  const solids: Solid[] = [];

  scene.background = new THREE.Color(0x061220);
  scene.fog = new THREE.Fog(0x061220, 34, 80);

  // Light: cool ambient from above, warm key light, spotlights on the podium.
  scene.add(new THREE.HemisphereLight(0xb8c9d8, 0x061220, 1.4));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(8, 20, 14);
  scene.add(key);

  // Floor with the site's fine grid
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(120, 100),
    new THREE.MeshStandardMaterial({ color: 0x0b1c2d, roughness: 0.92, metalness: 0.05 }),
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const grid = new THREE.GridHelper(120, 60, 0x2b4d6b, 0x163049);
  const gridMat = grid.material as THREE.Material;
  gridMat.transparent = true;
  gridMat.opacity = 0.55;
  grid.position.y = 0.005;
  scene.add(grid);

  // Aisle runner leading to the podium
  const runner = new THREE.Mesh(
    new THREE.PlaneGeometry(5, 30),
    new THREE.MeshStandardMaterial({ color: 0x10283d, roughness: 1 }),
  );
  runner.rotation.x = -Math.PI / 2;
  runner.position.set(0, 0.01, 1.5);
  scene.add(runner);

  // Recessed aisle lighting frames the path to the podium.
  const stripMat = new THREE.MeshBasicMaterial({ color: 0x739ab9 });
  for (const x of [-2.46, 2.46]) {
    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.008, 29.8), stripMat);
    strip.position.set(x, 0.014, 1.5);
    scene.add(strip);
  }
  const wash = new THREE.MeshBasicMaterial({
    map: texture(drawBlob('95,171,234', 0.44), renderer),
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const pool = new THREE.PlaneGeometry(6.6, 6.6);

  // Poster stands: double-sided boards in two rows
  const boardMat = new THREE.MeshStandardMaterial({
    color: 0x1d374e,
    roughness: 0.6,
    metalness: 0.2,
  });
  const legMat = new THREE.MeshStandardMaterial({
    color: 0x0d2236,
    roughness: 0.5,
    metalness: 0.6,
  });
  const boardGeo = new THREE.BoxGeometry(POSTER_W + 0.3, POSTER_H + 0.3, 0.08);
  const legGeo = new THREE.CylinderGeometry(0.035, 0.035, 1.05, 8);
  const posterGeo = new THREE.PlaneGeometry(POSTER_W, POSTER_H);
  const poleY = 1.05 + POSTER_H / 2;
  let seed = 1;
  for (const z of LAYOUT.rowZs) {
    for (const [col, x] of LAYOUT.boardXs.entries()) {
      const board = new THREE.Mesh(boardGeo, boardMat);
      board.position.set(x, poleY, z);
      scene.add(board);
      const light = new THREE.Mesh(pool, wash);
      light.rotation.x = -Math.PI / 2;
      light.position.set(x, 0.016, z);
      scene.add(light);
      frames.push(board);
      solids.push({ minX: x - 0.98, maxX: x + 0.98, minZ: z - 0.08, maxZ: z + 0.08 });
      for (const lx of [-0.65, 0.65]) {
        const leg = new THREE.Mesh(legGeo, legMat);
        leg.position.set(x + lx, 0.525, z);
        scene.add(leg);
      }
      for (const side of [1, -1]) {
        const featured = x === 0 && z === LAYOUT.rowZs[0] && side === 1;
        const info = featured ? example : posterInfo(seed, false, LAYOUT.topics[col]);
        const mesh = new THREE.Mesh(
          posterGeo,
          posterMaterial(texture(featured ? drawExample() : drawPoster(info, seed), renderer)),
        );
        mesh.position.set(x, poleY, z + side * 0.045);
        if (side < 0) mesh.rotation.y = Math.PI;
        scene.add(mesh);
        const normal = new THREE.Vector3(0, 0, side);
        posters.push({
          mesh,
          info,
          center: mesh.position.clone(),
          normal,
          width: POSTER_W,
          height: POSTER_H,
          view: new THREE.Vector3(x, 0, z + side * 1.9),
          facing: side > 0 ? Math.PI : 0,
          presenter: new THREE.Vector3(x + 1.25, 0, z + side * 0.85),
        });
        seed++;
      }
    }
  }

  // Topic areas: the topic of each column of stands, painted faintly on the floor in the
  // centre aisle and at the entrance side.
  const perTopic = LAYOUT.rowZs.length * 2;
  const labelGeo = new THREE.PlaneGeometry(4.6, 4.6 / 3.2);
  LAYOUT.topics.forEach((topic, col) => {
    const map = texture(drawFloorLabel(topic, perTopic), renderer);
    const mat = new THREE.MeshBasicMaterial({
      map,
      color: 0xf5c84c,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
    });
    for (const z of [0, 10.2]) {
      const label = new THREE.Mesh(labelGeo, mat);
      label.rotation.x = -Math.PI / 2;
      label.position.set(LAYOUT.boardXs[col], 0.02, z);
      scene.add(label);
    }
  });

  // Podium with the outstanding papers
  const podium = new THREE.Group();
  const platformMat = new THREE.MeshStandardMaterial({
    color: 0x10283d,
    roughness: 0.5,
    metalness: 0.25,
  });
  const platform = new THREE.Mesh(new THREE.BoxGeometry(24, 0.9, 7), platformMat);
  platform.position.set(0, 0.45, LAYOUT.podiumZ);
  podium.add(platform);
  const edgeMat = new THREE.MeshBasicMaterial({ color: 0xf5c84c });
  const edge = new THREE.Mesh(new THREE.BoxGeometry(24, 0.05, 0.05), edgeMat);
  edge.position.set(0, 0.9, LAYOUT.podiumZ + 3.5);
  podium.add(edge);
  for (let i = 0; i < 3; i++) {
    const step = new THREE.Mesh(
      new THREE.BoxGeometry(10 - i * 0.6, 0.3 * (i + 1), 0.6),
      platformMat,
    );
    step.position.set(0, 0.15 * (i + 1), LAYOUT.podiumZ + 3.5 + 0.6 * (2 - i) + 0.3);
    podium.add(step);
    const trim = new THREE.Mesh(new THREE.BoxGeometry(10 - i * 0.6, 0.025, 0.04), stripMat);
    trim.position.set(step.position.x, 0.3 * (i + 1), step.position.z + 0.3);
    podium.add(trim);
  }
  scene.add(podium);

  const bigW = 3.4;
  const bigH = bigW * 1.414;
  const bigGeo = new THREE.PlaneGeometry(bigW, bigH);
  const bigBoardGeo = new THREE.BoxGeometry(bigW + 0.4, bigH + 0.4, 0.12);
  const goldMat = new THREE.MeshStandardMaterial({
    color: 0xf5c84c,
    emissive: 0x6b4f0d,
    roughness: 0.35,
    metalness: 0.7,
  });
  [-6.5, 0, 6.5].forEach((x, i) => {
    const y = 0.9 + 0.5 + bigH / 2;
    const z = LAYOUT.podiumZ - 1.4;
    const frame = new THREE.Mesh(bigBoardGeo, goldMat);
    frame.position.set(x, y, z);
    scene.add(frame);
    frames.push(frame);
    solids.push({ minX: x - 1.95, maxX: x + 1.95, minZ: z - 0.1, maxZ: z + 0.1 });
    const info = posterInfo(900 + i, true);
    const mesh = new THREE.Mesh(
      bigGeo,
      posterMaterial(texture(drawPoster(info, 900 + i, 1024), renderer)),
    );
    mesh.position.set(x, y, z + 0.07);
    scene.add(mesh);
    posters.push({
      mesh,
      info,
      center: mesh.position.clone(),
      normal: new THREE.Vector3(0, 0, 1),
      width: bigW,
      height: bigH,
      view: new THREE.Vector3(x, 0, LAYOUT.podiumFront + 2.3),
      facing: Math.PI,
      presenter: new THREE.Vector3(x + 2.3, 0.9, z + 1.2),
    });

    const spot = new THREE.SpotLight(0xffe2a0, 60, 26, 0.32, 0.55, 1.4);
    spot.position.set(x, 11, z + 9);
    spot.target.position.set(x, y, z);
    scene.add(spot, spot.target);
  });

  // Backdrop with the seal
  const backdropW = 40;
  const backdrop = new THREE.Mesh(
    new THREE.PlaneGeometry(backdropW, backdropW / 3.2),
    new THREE.MeshBasicMaterial({ map: texture(drawBackdrop(), renderer), fog: true }),
  );
  backdrop.position.set(0, backdropW / 3.2 / 2, LAYOUT.podiumZ - 3.6);
  scene.add(backdrop);

  return { posters, frames, solids };
}
