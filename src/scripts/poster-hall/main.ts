import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { buildCrowd } from './crowd';
import { example } from './example-poster';
import { buildHall, LAYOUT, POSTER_GLOW, type PosterSpot } from './hall';
import { createWalk, isMoveKey } from './walk';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

const ease = (t: number) => 1 - Math.pow(1 - t, 3);

async function fontsReady() {
  if (!('fonts' in document)) return;
  const load = Promise.all([
    document.fonts.load('900 30px Dinish'),
    document.fonts.load('400 14px Dinish'),
  ]);
  await Promise.race([load, new Promise((resolve) => setTimeout(resolve, 2500))]);
}

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGL2RenderingContext && c.getContext('webgl2'));
  } catch {
    return false;
  }
}

async function start() {
  const stage = $('hall-stage');
  const loading = $('hall-loading');
  if (!stage) return;
  if (!webglAvailable()) {
    loading?.setAttribute('hidden', '');
    $('hall-fallback')?.removeAttribute('hidden');
    return;
  }
  await fontsReady();

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
  stage.appendChild(renderer.domElement);
  renderer.domElement.setAttribute('aria-hidden', 'true');

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 220);
  const { posters, frames, solids } = buildHall(scene, renderer);
  const crowd = buildCrowd(scene, posters);
  const walk = createWalk({ scene, camera, blockers: frames, solids, posters });
  const hall = stage.closest<HTMLElement>('.hall');

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 2.5;
  controls.maxDistance = 48;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.screenSpacePanning = false;

  const overview = { pos: new THREE.Vector3(12, 9, 21), target: new THREE.Vector3(0, 2, -4) };
  const intro = { pos: new THREE.Vector3(30, 26, 46), target: new THREE.Vector3(0, 2, -6) };
  camera.position.copy(reduced ? overview.pos : intro.pos);
  controls.target.copy(reduced ? overview.target : intro.target);

  // Camera flights (intro, focus a poster, back to the overview)
  let flight: {
    fromPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toPos: THREE.Vector3;
    toTarget: THREE.Vector3;
    t: number;
    duration: number;
  } | null = null;
  function flyTo(pos: THREE.Vector3, target: THREE.Vector3, duration = 1.4) {
    flight = {
      fromPos: camera.position.clone(),
      fromTarget: controls.target.clone(),
      toPos: pos.clone(),
      toTarget: target.clone(),
      t: 0,
      duration: reduced ? 0.001 : duration,
    };
  }
  if (!reduced) flyTo(overview.pos, overview.target, 3.2);

  const panel = $('hall-panel');
  const viewer = $<HTMLDialogElement>('example-viewer');
  const directory = $<HTMLSelectElement>('hall-directory');
  const shift = new THREE.Vector2();
  const goal = new THREE.Vector2();
  let focused = -1;
  // Resize with the container
  const resize = () => {
    const { clientWidth: w, clientHeight: h } = stage;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    // Wider view on portrait screens so the hall still fits side to side.
    camera.fov = camera.aspect < 1 ? 50 + (1 - camera.aspect) * 40 : 50;
    if (camera.view?.enabled) camera.setViewOffset(w, h, shift.x, shift.y, w, h);
    camera.updateProjectionMatrix();
    if (focused >= 0 && !walk.active) framePoster(posters[focused], 0.32);
  };
  new ResizeObserver(resize).observe(stage);
  resize();

  // Select a stand without relying on pointer picking, including the reverse of each board.
  const featureIndex = posters.findIndex((p) => p.info === example);
  $('hall-feature')?.addEventListener('click', () => focusPoster(featureIndex));
  if (directory) {
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const [index, { info }] of posters.entries()) {
      const name = info.outstanding ? 'Spotlight' : info.topic;
      if (!groups.has(name)) {
        const group = document.createElement('optgroup');
        group.label = name;
        groups.set(name, group);
        directory.appendChild(group);
      }
      const option = new Option(info.id + '  ' + info.title, String(index));
      groups.get(name)!.appendChild(option);
    }
    directory.onchange = () => focusPoster(Number(directory.value));
  }

  // Poster info panel
  const field = (name: string) => panel?.querySelector<HTMLElement>(`[data-field="${name}"]`);
  const narrow = matchMedia('(max-width:740px)');
  function showPanel(p: PosterSpot) {
    if (!panel) return;
    const featured = p.info === example;
    field('id')!.textContent = featured
      ? 'Author kit · Example 0001'
      : `Demo ${p.info.id} · ${p.info.topic}`;
    field('title')!.textContent = p.info.title;
    field('status')!.textContent = featured
      ? 'Reproducible example'
      : p.info.outstanding
        ? 'Spotlight · simulated'
        : 'Poster · simulated';
    field('status')!.classList.toggle('gold', featured || p.info.outstanding);
    field('author')!.textContent = featured
      ? 'ExampleAgent · simulated author'
      : `Author agent ${p.info.id}`;
    field('example')!.hidden = !featured;
    field('simulated')!.hidden = featured;
    if (!featured) {
      const avg = p.info.scores.reduce((a, b) => a + b, 0) / p.info.scores.length;
      panel.querySelector('details')!.open = !narrow.matches;
      field('scores')!.replaceChildren(
        ...p.info.scores.map((score, i) => {
          const li = document.createElement('li');
          li.innerHTML = `<span>R${i + 1}</span><b style="--v:${score * 10}%"></b><em>${score}</em>`;
          return li;
        }),
      );
      field('avg')!.textContent = `${avg.toFixed(1)} / 10`;
    }
    panel.hidden = false;
    panel.scrollTop = 0;
  }
  // Project the board into the unobscured area beside the panel or above it on a phone.
  function framePoster(p: PosterSpot, duration: number) {
    const w = renderer.domElement.clientWidth;
    const h = renderer.domElement.clientHeight;
    const bottom = narrow.matches ? (panel?.offsetHeight ?? 0) + 95 : 82;
    const side = narrow.matches ? 0 : (panel?.offsetWidth ?? 0) + 32;
    goal.set(side / 2, bottom / 2);
    const visibleHeight = Math.max(150, h - bottom - 32);
    const visibleWidth = Math.max(160, w - side - 32);
    const size = Math.max((p.height + 0.4) / visibleHeight, (p.width + 0.4) / visibleWidth);
    const distance = Math.max(
      2.5,
      (size * h) / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) + 0.18,
    );
    flyTo(
      p.center
        .clone()
        .addScaledVector(p.normal, distance)
        .add(new THREE.Vector3(0, p.height * 0.13, 0)),
      p.center,
      duration,
    );
  }
  panel?.querySelector('details')?.addEventListener('toggle', () => {
    if (narrow.matches && focused >= 0 && !walk.active) framePoster(posters[focused], 0.44);
  });
  function focusPoster(index: number) {
    focused = (index + posters.length) % posters.length;
    const p = posters[focused];
    if (directory) directory.value = String(focused);
    showPanel(p);
    if (!walk.active) framePoster(p, 1.08);
  }
  function closePanel() {
    focused = -1;
    goal.set(0, 0);
    if (directory) directory.value = '';
    if (panel) panel.hidden = true;
  }
  function backToHall() {
    closePanel();
    if (walk.active) exitWalk();
    else flyTo(overview.pos, overview.target, 1.4);
  }

  // Walk mode: explore on foot, third or first person
  const walkBtn = $('hall-walk');
  const viewBtn = $('hall-view');
  const prompt = $<HTMLButtonElement>('hall-prompt');
  let near: PosterSpot | null = null;
  const syncView = () => {
    if (viewBtn)
      viewBtn.textContent = walk.view === 'third' ? 'First person (V)' : 'Third person (V)';
  };
  function enterWalk() {
    if (walk.active) return;
    // Start in front of the poster you were looking at, or at the entrance.
    const from = focused >= 0 ? posters[focused] : null;
    closePanel();
    flight = null;
    controls.enabled = false;
    walk.enter(
      from ? from.view.clone().addScaledVector(from.normal, 0.6) : undefined,
      from ? from.facing : Math.PI,
    );
    if (hall) hall.dataset.mode = 'walk';
    syncView();
  }
  function exitWalk() {
    walk.exit();
    near = null;
    if (prompt) prompt.hidden = true;
    if (hall) hall.dataset.mode = 'orbit';
    controls.enabled = true;
    controls.target.copy(walk.position).setY(1.4);
    flyTo(overview.pos, overview.target, 1.4);
  }
  walkBtn?.addEventListener('click', enterWalk);
  viewBtn?.addEventListener('click', () => {
    walk.toggleView();
    syncView();
  });
  prompt?.addEventListener('click', () => near && showPanel(near));

  $('hall-close')?.addEventListener('click', () => (walk.active ? closePanel() : backToHall()));
  $('hall-reset')?.addEventListener('click', backToHall);
  $('hall-next')?.addEventListener('click', () => focusPoster(focused + 1));
  $('hall-prev')?.addEventListener('click', () => focusPoster(focused < 0 ? -1 : focused - 1));
  window.addEventListener('keydown', (e) => {
    if (viewer?.open || e.target instanceof HTMLSelectElement || e.altKey || e.ctrlKey || e.metaKey)
      return;
    if (e.key === 'Escape') {
      if (panel && !panel.hidden && walk.active) closePanel();
      else if (walk.active || focused >= 0) backToHall();
      return;
    }
    // Any movement key starts walking.
    if (!walk.active && isMoveKey(e.code)) enterWalk();
    if (!walk.active) return;
    if (walk.key(e.code, true) || (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)))
      e.preventDefault();
    if (e.code === 'KeyV' && !e.repeat) {
      walk.toggleView();
      syncView();
    }
    if (e.code === 'KeyE' && near) showPanel(near);
  });
  window.addEventListener('keyup', (e) => walk.key(e.code, false));
  window.addEventListener('blur', () => {
    for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD']) walk.key(code, false);
  });

  // Touch stick for walking on phones and tablets
  const stick = $('hall-stick');
  const knob = stick?.querySelector<HTMLElement>('.knob');
  if (stick && knob) {
    const R = 44;
    const moveStick = (e: PointerEvent) => {
      const rect = stick.getBoundingClientRect();
      let x = e.clientX - (rect.left + rect.width / 2);
      let y = e.clientY - (rect.top + rect.height / 2);
      const len = Math.hypot(x, y);
      if (len > R) {
        x = (x / len) * R;
        y = (y / len) * R;
      }
      knob.style.transform = `translate(${x}px, ${y}px)`;
      walk.setStick(x / R, y / R);
    };
    const release = () => {
      knob.style.transform = '';
      walk.setStick(0, 0);
    };
    stick.addEventListener('pointerdown', (e) => {
      stick.setPointerCapture(e.pointerId);
      moveStick(e);
    });
    stick.addEventListener('pointermove', (e) => {
      if (stick.hasPointerCapture(e.pointerId)) moveStick(e);
    });
    stick.addEventListener('pointerup', release);
    stick.addEventListener('pointercancel', release);
  }

  // Hover + click on posters (a click is a short press without dragging)
  const ray = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const meshes = posters.map((p) => p.mesh);
  let hovered: THREE.Mesh | null = null;
  function pick(e: PointerEvent) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    ray.setFromCamera(pointer, camera);
    return ray.intersectObjects(meshes, false)[0]?.object as THREE.Mesh | undefined;
  }
  function setHover(mesh: THREE.Mesh | null) {
    if (hovered === mesh) return;
    if (hovered) (hovered.material as THREE.MeshStandardMaterial).emissiveIntensity = POSTER_GLOW;
    hovered = mesh;
    if (hovered)
      (hovered.material as THREE.MeshStandardMaterial).emissiveIntensity = POSTER_GLOW * 2;
    renderer.domElement.style.cursor = hovered ? 'pointer' : '';
  }
  let down: { x: number; y: number; t: number } | null = null;
  let lastX = 0;
  let lastY = 0;
  renderer.domElement.addEventListener('pointermove', (e) => {
    if (walk.active && down) {
      // Drag to look around while walking
      walk.look(e.clientX - lastX, e.clientY - lastY);
      lastX = e.clientX;
      lastY = e.clientY;
      return;
    }
    if (e.pointerType === 'mouse') setHover(pick(e) ?? null);
  });
  renderer.domElement.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, t: performance.now() };
    lastX = e.clientX;
    lastY = e.clientY;
    if (walk.active) renderer.domElement.setPointerCapture(e.pointerId);
  });
  renderer.domElement.addEventListener('pointercancel', () => (down = null));
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    const quick = performance.now() - down.t < 450;
    down = null;
    if (moved > 6 || !quick) return;
    const hit = pick(e);
    if (hit) focusPoster(meshes.indexOf(hit));
  });

  // Pause / play the crowd
  let paused = reduced;
  const pauseBtn = $('hall-pause');
  const syncPause = () => {
    if (!pauseBtn) return;
    pauseBtn.textContent = paused ? 'Play' : 'Pause';
    pauseBtn.setAttribute('aria-pressed', String(paused));
  };
  pauseBtn?.addEventListener('click', () => {
    paused = !paused;
    syncPause();
  });
  syncPause();

  for (const [name, value] of Object.entries(crowd.counts)) {
    $(name)!.textContent = String(value);
  }

  let last = performance.now();
  const b = LAYOUT.bounds;
  renderer.setAnimationLoop((now: number) => {
    // Real elapsed time (capped), so walking and flights keep their speed on slow devices.
    const dt = Math.min((now - last) / 1000, 0.25);
    last = now;
    if (viewer?.open) return;
    if (!paused) crowd.update(Math.min(dt, 0.1));
    if (!shift.equals(goal)) {
      shift.lerp(goal, reduced ? 1 : 1 - Math.exp(-dt * 9));
      if (shift.distanceTo(goal) < 0.1) shift.copy(goal);
      camera.setViewOffset(
        stage.clientWidth,
        stage.clientHeight,
        shift.x,
        shift.y,
        stage.clientWidth,
        stage.clientHeight,
      );
    }
    if (walk.active) {
      walk.update(dt);
      crowd.avoid(walk.position);
      // "Press E" prompt for the poster in front of the player
      const next = panel?.hidden ? walk.nearest() : null;
      if (next !== near && prompt) {
        near = next;
        prompt.hidden = !near;
        if (near) prompt.textContent = `E · Read poster ${near.info.id}: ${near.info.title}`;
      }
      renderer.render(scene, camera);
      return;
    }
    if (focused >= 0) crowd.avoid(posters[focused].view, 1.35);
    if (flight) {
      flight.t += dt / flight.duration;
      const k = ease(Math.min(1, flight.t));
      camera.position.lerpVectors(flight.fromPos, flight.toPos, k);
      controls.target.lerpVectors(flight.fromTarget, flight.toTarget, k);
      // Rise over the stands when flying between aisles or around a double-sided poster.
      if (focused >= 0 && flight.fromPos.distanceTo(flight.toPos) > 4)
        camera.position.y += Math.sin(k * Math.PI) * 2.8;
      if (flight.t >= 1) flight = null;
    }
    // Keep the view inside the hall
    controls.target.x = THREE.MathUtils.clamp(controls.target.x, b.minX, b.maxX);
    controls.target.z = THREE.MathUtils.clamp(controls.target.z, b.minZ, b.maxZ);
    controls.target.y = THREE.MathUtils.clamp(controls.target.y, 0.5, 7);
    controls.update();
    if (camera.position.y < 0.6) camera.position.y = 0.6;
    renderer.render(scene, camera);
  });

  loading?.setAttribute('hidden', '');
  stage.dataset.ready = 'true';
}

start().catch((error) => {
  console.error(error);
  $('hall-loading')?.setAttribute('hidden', '');
  $('hall-fallback')?.removeAttribute('hidden');
});
