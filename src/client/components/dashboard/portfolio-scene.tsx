import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { cn } from "@/lib/utils";
import { caption, notable, pins, wallTone, type Building, TONE_CSS, type CityMode, type Tone } from "./portfolio-model";

/**
 * The 3D street. Kept in its own module so three.js only loads with the
 * dashboard, and never at all if the browser has no WebGL.
 *
 * Mounts once; buildings, view and theme changes rebuild or recolour in place.
 */


const BRICKS = ["#9b5a43", "#b98e5f", "#d9d2c5", "#8a6a55", "#a8743f", "#c9b8a0", "#7f4c3c"];
const DOORS = ["--door-blue", "--door-red", "--door-green", "--door-plum", "--door-teal", "--door-ink"];
const CELL_X = 4.6;
const CELL_Z = 6.2;
const FLOOR_H = 0.95;

interface Footprint { w: number; d: number; roof: "pitched" | "flat" | "hipped" }
const FOOTPRINT: Record<Building["kind"], Footprint> = {
  block: { w: 2.8, d: 2.4, roof: "flat" },
  terrace: { w: 1.5, d: 2.2, roof: "pitched" },
  semi: { w: 2.0, d: 2.2, roof: "hipped" },
  detached: { w: 2.5, d: 2.4, roof: "hipped" },
  bungalow: { w: 2.8, d: 2.2, roof: "hipped" },
  shop: { w: 2.8, d: 2.2, roof: "flat" },
  maisonette: { w: 1.9, d: 2.2, roof: "pitched" },
};

/** A small deterministic PRNG so the street looks the same on every visit. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

/** A CSS colour as a THREE.Color: a `--name`, a `var(--name)` or a literal. */
function cssColor(value: string, fallback = "#888888"): THREE.Color {
  const name = value.match(/^var\((--[\w-]+)\)$/)?.[1] ?? (value.startsWith("--") ? value : null);
  const v = name ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() : value;
  try { return new THREE.Color(v || fallback); } catch { return new THREE.Color(fallback); }
}

export function useIsDark(): boolean {
  const read = () => {
    const t = document.documentElement.dataset.theme;
    if (t === "dark") return true;
    if (t === "light") return false;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  };
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const update = () => setDark(read());
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener("change", update);
    return () => { mo.disconnect(); mq?.removeEventListener("change", update); };
  }, []);
  return dark;
}

interface Placed {
  b: Building;
  group: THREE.Group;
  walls: THREE.MeshStandardMaterial;
  brick: THREE.Color;
  top: THREE.Vector3;
  pinGroup: THREE.Group;
}

interface World {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  hemi: THREE.HemisphereLight;
  sun: THREE.DirectionalLight;
  city: THREE.Group;
  placed: Placed[];
  litWin: THREE.MeshStandardMaterial;
  darkWin: THREE.MeshStandardMaterial;
  ground: THREE.MeshStandardMaterial;
  road: THREE.MeshStandardMaterial;
  tree: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
}

export default function PortfolioScene({
  buildings,
  mode,
  onOpen,
  className,
}: {
  buildings: Building[];
  mode: CityMode;
  onOpen: (id: number) => void;
  className?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<World | null>(null);
  const labelRefs = useRef(new Map<number, HTMLButtonElement>());
  const hoverRef = useRef<number | null>(null);
  const modeRef = useRef(mode);
  const onOpenRef = useRef(onOpen);
  const [hover, setHover] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const dark = useIsDark();
  modeRef.current = mode;
  onOpenRef.current = onOpen;

  // ── Renderer, camera, controls, loop: once. ──
  useEffect(() => {
    const wrap = wrapRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "low-power" });
    } catch {
      setFailed(true);
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.domElement.style.display = "block";
    // Vertical swipes still scroll the page on a phone; sideways turns the street, two fingers zoom.
    renderer.domElement.style.touchAction = "pan-y";
    wrap.insertBefore(renderer.domElement, wrap.firstChild);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 400);

    // Plain scrolling must still scroll the page; zoom is pinch, or Ctrl/⌘ + scroll.
    // Registered before OrbitControls so it can stop the event reaching them.
    const onWheel = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) e.stopImmediatePropagation(); };
    renderer.domElement.addEventListener("wheel", onWheel, { capture: true });

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = true;
    controls.screenSpacePanning = false;
    controls.maxPolarAngle = Math.PI * 0.44;
    controls.minPolarAngle = Math.PI * 0.12;

    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0008;
    sun.shadow.normalBias = 0.02;
    scene.add(sun, sun.target);

    const city = new THREE.Group();
    scene.add(city);

    const world: World = {
      renderer, scene, camera, controls, hemi, sun, city, placed: [],
      litWin: new THREE.MeshStandardMaterial({ color: 0xffd58a, emissive: 0xffc560, emissiveIntensity: 1.2 }),
      darkWin: new THREE.MeshStandardMaterial({ color: 0x1d2630, roughness: 0.3, metalness: 0.2 }),
      ground: new THREE.MeshStandardMaterial({ color: 0x2a3a2e, roughness: 1 }),
      road: new THREE.MeshStandardMaterial({ color: 0x2b2b2e, roughness: 0.95 }),
      tree: new THREE.MeshStandardMaterial({ color: 0x2f6b3f, roughness: 0.9, flatShading: true }),
      roof: new THREE.MeshStandardMaterial({ color: 0x3b3f4a, roughness: 0.8, flatShading: true }),
    };
    worldRef.current = world;

    const resize = () => {
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = `${w}px`;
      renderer.domElement.style.height = `${h}px`;
      camera.aspect = w / h;
      // On a narrow (phone) frame widen the lens so the whole street still fits.
      camera.fov = camera.aspect < 1.3 ? 52 : camera.aspect < 1.8 ? 46 : 38;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();

    // ── Picking: hover highlights, a click (not a drag) opens the home. ──
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const pick = (e: PointerEvent): number | null => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(world.placed.map((p) => p.group), true)[0];
      let o: THREE.Object3D | null = hit?.object ?? null;
      while (o && o.userData.buildingId === undefined) o = o.parent;
      return o ? (o.userData.buildingId as number) : null;
    };
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const id = pick(e);
      if (id !== hoverRef.current) { hoverRef.current = id; setHover(id); }
      renderer.domElement.style.cursor = id !== null ? "pointer" : "grab";
    };
    const onUp = (e: PointerEvent) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 6) return;
      const id = pick(e);
      if (id !== null) onOpenRef.current(id);
    };
    const onLeave = () => { hoverRef.current = null; setHover(null); };
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointerleave", onLeave);

    // ── Loop: paused off-screen and in hidden tabs; no bobbing if motion is reduced. ──
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let visible = true;
    const io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; });
    io.observe(wrap);
    const v = new THREE.Vector3();
    const clock = new THREE.Clock();
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      if (!visible || document.hidden) return;
      const t = clock.getElapsedTime();
      controls.update();
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      for (const p of world.placed) {
        if (!still) {
          p.pinGroup.position.y = Math.sin(t * 2 + p.b.id) * 0.12;
          p.pinGroup.rotation.y = t * 0.8;
        }
        const el = labelRefs.current.get(p.b.id);
        if (!el) continue;
        v.copy(p.top).project(camera);
        if (v.z > 1 || v.x < -1.1 || v.x > 1.1 || v.y < -1.1 || v.y > 1.2) {
          el.style.opacity = "0";
          continue;
        }
        el.style.opacity = "";
        el.style.transform = `translate(-50%, -50%) translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px)`;
        el.style.zIndex = String(1000 - Math.round(v.z * 900));
      }
      renderer.render(scene, camera);
    };
    frame();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      renderer.domElement.removeEventListener("wheel", onWheel, { capture: true });
      renderer.domElement.removeEventListener("pointerdown", onDown);
      renderer.domElement.removeEventListener("pointermove", onMove);
      renderer.domElement.removeEventListener("pointerup", onUp);
      renderer.domElement.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else mat?.dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
      worldRef.current = null;
    };
  }, []);

  // ── Build the street whenever the homes change. ──
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    const { city } = world;
    city.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      const mat = m.material as THREE.Material | undefined;
      // Shared materials live on the world; only per-building ones are disposed.
      if (mat && (mat as THREE.Material).userData.own) mat.dispose();
    });
    city.clear();
    world.placed = [];

    const n = buildings.length;
    const cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.4)));
    const rows = Math.max(1, Math.ceil(n / cols));
    const spanX = cols * CELL_X;
    const spanZ = rows * CELL_Z;
    const x0 = -spanX / 2 + CELL_X / 2;
    const z0 = -spanZ / 2 + CELL_Z / 2;
    const rand = rng(n * 7919 + 17);

    // Ground, roads (one in front of each row) and pavements.
    const groundSize = Math.max(spanX, spanZ) + 40;
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(groundSize, groundSize), world.ground);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    city.add(ground);
    for (let r = 0; r < rows; r++) {
      const road = new THREE.Mesh(new THREE.PlaneGeometry(spanX + 12, 1.8), world.road);
      road.rotation.x = -Math.PI / 2;
      road.position.set(0, 0.01, z0 + r * CELL_Z + CELL_Z / 2 - 0.9);
      road.receiveShadow = true;
      city.add(road);
      // Centre-line dashes.
      const dashGeo = new THREE.PlaneGeometry(0.5, 0.06);
      const dashMat = new THREE.MeshBasicMaterial({ color: 0xbfb8a8, transparent: true, opacity: 0.5 });
      dashMat.userData.own = true;
      for (let x = -spanX / 2 - 5; x < spanX / 2 + 5; x += 1.3) {
        const dash = new THREE.Mesh(dashGeo, dashMat);
        dash.rotation.x = -Math.PI / 2;
        dash.position.set(x, 0.02, road.position.z);
        city.add(dash);
      }
    }

    const winGeo = new THREE.PlaneGeometry(0.32, 0.42);
    const lit: THREE.Matrix4[] = [];
    const unlit: THREE.Matrix4[] = [];
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const one = new THREE.Vector3(1, 1, 1);

    buildings.forEach((b, i) => {
      const fp = FOOTPRINT[b.kind];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const g = new THREE.Group();
      g.userData.buildingId = b.id;
      g.position.set(x0 + col * CELL_X + (rand() - 0.5) * 0.4, 0, z0 + row * CELL_Z - 0.6);
      g.rotation.y = (rand() - 0.5) * 0.08;
      city.add(g);

      const r = rng(b.id * 2654435761);
      const brick = new THREE.Color(BRICKS[Math.floor(r() * BRICKS.length)]);
      const walls = new THREE.MeshStandardMaterial({ color: brick.clone(), roughness: 0.85 });
      walls.userData.own = true;
      const h = b.floors * FLOOR_H + 0.25;
      const body = new THREE.Mesh(new THREE.BoxGeometry(fp.w, h, fp.d), walls);
      body.position.y = h / 2;
      body.castShadow = body.receiveShadow = true;
      g.add(body);

      // Roof.
      let roofTop = h;
      if (fp.roof === "flat") {
        const lip = new THREE.Mesh(new THREE.BoxGeometry(fp.w + 0.12, 0.14, fp.d + 0.12), world.roof);
        lip.position.y = h + 0.07;
        lip.castShadow = true;
        g.add(lip);
        roofTop = h + 0.14;
        if (b.kind === "block") {
          const plant = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.35, 0.5), world.roof);
          plant.position.set(fp.w * 0.2, h + 0.3, -fp.d * 0.15);
          plant.castShadow = true;
          g.add(plant);
          roofTop += 0.35;
        }
      } else {
        const rh = fp.roof === "hipped" ? 0.85 : 1.0;
        const geo = fp.roof === "hipped"
          ? new THREE.ConeGeometry(Math.SQRT2, rh, 4, 1).rotateY(Math.PI / 4)
          : (() => {
              const s = new THREE.Shape();
              s.moveTo(-fp.w / 2 - 0.08, 0); s.lineTo(fp.w / 2 + 0.08, 0); s.lineTo(0, rh); s.closePath();
              const e = new THREE.ExtrudeGeometry(s, { depth: fp.d + 0.16, bevelEnabled: false });
              e.translate(0, 0, -(fp.d + 0.16) / 2);
              return e;
            })();
        const roof = new THREE.Mesh(geo, world.roof);
        if (fp.roof === "hipped") {
          roof.scale.set(fp.w / 2 + 0.08, 1, fp.d / 2 + 0.08);
          roof.position.y = h + rh / 2;
        } else {
          roof.position.y = h;
        }
        roof.castShadow = true;
        g.add(roof);
        roofTop = h + rh;
        // A chimney on most houses.
        if (r() > 0.25) {
          const ch = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.6, 0.22), walls);
          ch.position.set(fp.w * 0.28, h + rh * 0.55, -fp.d * 0.2);
          ch.castShadow = true;
          g.add(ch);
        }
      }

      // Front door, in one of the app's painted door colours.
      const doorMat = new THREE.MeshStandardMaterial({ color: cssColor(DOORS[Math.floor(r() * DOORS.length)]), roughness: 0.5 });
      doorMat.userData.own = true;
      const door = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.62, 0.05), doorMat);
      door.position.set(b.kind === "shop" ? fp.w * 0.32 : -fp.w * 0.22, 0.31, fp.d / 2 + 0.02);
      g.add(door);
      if (b.kind === "shop") {
        const glassMat = new THREE.MeshStandardMaterial({ color: 0x9fc3d1, roughness: 0.1, metalness: 0.3, emissive: 0x334455, emissiveIntensity: 0.4 });
        glassMat.userData.own = true;
        const glass = new THREE.Mesh(new THREE.BoxGeometry(fp.w * 0.5, 0.6, 0.04), glassMat);
        glass.position.set(-fp.w * 0.12, 0.42, fp.d / 2 + 0.02);
        g.add(glass);
        const awning = new THREE.Mesh(new THREE.BoxGeometry(fp.w * 0.95, 0.06, 0.4), doorMat);
        awning.position.set(0, 0.86, fp.d / 2 + 0.2);
        awning.rotation.x = 0.25;
        g.add(awning);
      }

      // Windows on the front, back and sides: lit in proportion to how much is let.
      const g2w = new THREE.Matrix4();
      g.updateMatrixWorld();
      g2w.copy(g.matrixWorld);
      const slots: THREE.Matrix4[] = [];
      const perRowFront = Math.max(2, Math.floor((fp.w - 0.3) / 0.6));
      const perRowSide = Math.max(1, Math.floor((fp.d - 0.5) / 0.7));
      for (let f = 0; f < b.floors; f++) {
        if (f === 0 && b.kind === "shop") continue;
        const y = f * FLOOR_H + 0.62;
        for (let k = 0; k < perRowFront; k++) {
          const x = -fp.w / 2 + (fp.w / (perRowFront + 1)) * (k + 1);
          if (f === 0 && Math.abs(x - door.position.x) < 0.35) continue;
          for (const side of [1, -1]) {
            q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), side === 1 ? 0 : Math.PI);
            slots.push(new THREE.Matrix4().multiplyMatrices(g2w, m4.compose(new THREE.Vector3(x, y, side * (fp.d / 2 + 0.011)), q, one)));
          }
        }
        for (let k = 0; k < perRowSide; k++) {
          const z = -fp.d / 2 + (fp.d / (perRowSide + 1)) * (k + 1);
          for (const side of [1, -1]) {
            q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), side * Math.PI / 2);
            slots.push(new THREE.Matrix4().multiplyMatrices(g2w, m4.compose(new THREE.Vector3(side * (fp.w / 2 + 0.011), y, z), q, one)));
          }
        }
      }
      const share = b.total ? b.let / b.total : 0;
      const wr = rng(b.id * 97 + 3);
      for (const s of slots) (wr() < share * 0.92 + (share > 0 ? 0.05 : 0) ? lit : unlit).push(s);

      // Pins over the roof: added per view in the recolour effect.
      const pinGroup = new THREE.Group();
      pinGroup.userData.pinsFor = b.id;
      const pinHolder = new THREE.Group();
      pinHolder.position.y = roofTop + 0.55;
      pinHolder.add(pinGroup);
      g.add(pinHolder);

      // Labels hang on the front of the building, leaving the roof pins visible.
      const top = new THREE.Vector3(0, Math.min(h * 0.55, 2.4), fp.d / 2 + 0.1).applyMatrix4(g.matrixWorld);
      world.placed.push({ b, group: g, walls, brick, top, pinGroup });
    });

    for (const [list, mat] of [[lit, world.litWin], [unlit, world.darkWin]] as const) {
      if (!list.length) continue;
      const im = new THREE.InstancedMesh(winGeo, mat, list.length);
      list.forEach((m, k) => im.setMatrixAt(k, m));
      im.instanceMatrix.needsUpdate = true;
      city.add(im);
    }

    // Trees around the edges and in the gaps between rows.
    const treeGeo = new THREE.IcosahedronGeometry(0.75, 0);
    const trunkGeo = new THREE.CylinderGeometry(0.08, 0.1, 0.7, 5);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5a4030 });
    trunkMat.userData.own = true;
    const addTree = (x: number, z: number, s: number) => {
      const t = new THREE.Group();
      const trunk = new THREE.Mesh(trunkGeo, trunkMat);
      trunk.position.y = 0.35 * s;
      trunk.scale.setScalar(s);
      const crown = new THREE.Mesh(treeGeo, world.tree);
      crown.position.y = 1.1 * s;
      crown.scale.setScalar(s);
      crown.rotation.set(rand() * 3, rand() * 3, 0);
      crown.castShadow = true;
      t.add(trunk, crown);
      t.position.set(x, 0, z);
      city.add(t);
    };
    const edge = Math.max(spanX, spanZ) / 2 + 3;
    for (let k = 0; k < 28 + n; k++) {
      const a = rand() * Math.PI * 2;
      const d = edge + rand() * 8;
      addTree(Math.cos(a) * d * (spanX / Math.max(spanX, spanZ) + 0.3), Math.sin(a) * d * (spanZ / Math.max(spanX, spanZ) + 0.3), 0.8 + rand() * 0.7);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c <= cols; c++) {
        if (rand() < 0.45) addTree(x0 - CELL_X / 2 + c * CELL_X, z0 + r * CELL_Z - 2.2 + rand() * 0.6, 0.55 + rand() * 0.3);
      }
    }

    // Street lamps along each road.
    const lampMat = new THREE.MeshStandardMaterial({ color: 0x333333 });
    const bulbMat = new THREE.MeshStandardMaterial({ color: 0xffe2a8, emissive: 0xffd27a, emissiveIntensity: 2 });
    lampMat.userData.own = bulbMat.userData.own = true;
    bulbMat.userData.bulb = true;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c += 2) {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.04, 1.4, 5), lampMat);
        const x = x0 + c * CELL_X + CELL_X / 2;
        const z = z0 + r * CELL_Z + CELL_Z / 2 - 1.95;
        pole.position.set(x, 0.7, z);
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), bulbMat);
        bulb.position.set(x, 1.42, z);
        city.add(pole, bulb);
      }
    }

    // Frame the camera on the street and light it from the south-west.
    const span = Math.max(spanX, spanZ * 0.9, 10);
    world.controls.target.set(0, 0.8, 0);
    world.camera.position.set(span * 0.55, span * 0.62, span * 0.95);
    world.controls.minDistance = 5;
    world.controls.maxDistance = span * 2.6;
    world.camera.far = span * 8;
    world.camera.updateProjectionMatrix();
    world.controls.update();
    world.sun.position.set(-span * 0.6, span * 1.1, span * 0.5);
    const sc = world.sun.shadow.camera;
    sc.left = -span; sc.right = span; sc.top = span; sc.bottom = -span;
    sc.near = 1; sc.far = span * 4;
    sc.updateProjectionMatrix();
    setLayoutVersion((x) => x + 1);
  }, [buildings]);

  // ── Day or night, from the app's theme. ──
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    const bg = cssColor("--card", dark ? "#1c191c" : "#ffffff");
    const sky = dark ? new THREE.Color("#0e1620").lerp(bg, 0.35) : new THREE.Color("#dfe9ef").lerp(bg, 0.35);
    world.scene.background = sky;
    world.scene.fog = new THREE.Fog(sky, 30, 120);
    world.hemi.color.set(dark ? 0x6c7fa6 : 0xffffff);
    world.hemi.groundColor.set(dark ? 0x101418 : 0x8a7a66);
    world.hemi.intensity = dark ? 1.1 : 1.4;
    world.sun.color.set(dark ? 0x9fb4e0 : 0xfff1dc);
    world.sun.intensity = dark ? 1.1 : 2.2;
    world.ground.color.set(dark ? 0x2a3d31 : 0x8fae7d);
    world.road.color.set(dark ? 0x34363c : 0x6d6a66);
    world.tree.color.set(dark ? 0x24543a : 0x4e8f4c);
    world.roof.color.set(dark ? 0x3a4050 : 0x5a5f6b);
    world.litWin.emissiveIntensity = dark ? 1.6 : 0.35;
    world.darkWin.color.set(dark ? 0x10161d : 0x3a4a58);
    world.city.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (mat?.userData?.bulb) mat.emissiveIntensity = dark ? 2.5 : 0.2;
    });
    world.renderer.toneMappingExposure = dark ? 1.15 : 1.0;
  }, [dark, layoutVersion]);

  // ── Recolour walls and swap pins for the current view. ──
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    const tones = Object.fromEntries(
      (Object.keys(TONE_CSS) as Tone[]).map((t) => [t, cssColor(TONE_CSS[t])]),
    ) as Record<Tone, THREE.Color>;
    const pinGeo = new THREE.SphereGeometry(0.17, 12, 10);
    const stemGeo = new THREE.ConeGeometry(0.1, 0.32, 10);
    for (const p of world.placed) {
      const tone = wallTone(p.b, mode);
      const c = p.brick.clone();
      if (dark) c.multiplyScalar(0.8);
      // Problems are painted strongly; "fine" is only a hint so the problems stand out.
      if (tone === "neutral") c.lerp(new THREE.Color(dark ? 0x3a3a40 : 0xb5b0aa), 0.75);
      else if (tone === "good") c.lerp(tones.good, 0.28).lerp(new THREE.Color(dark ? 0x3a3a40 : 0xcfc9c2), 0.25);
      else if (tone) c.lerp(tones[tone], 0.78);
      p.walls.color.copy(c);

      p.pinGroup.children.forEach((ch) => {
        ch.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose(); (m.material as THREE.Material | undefined)?.dispose(); });
      });
      p.pinGroup.clear();
      const list = pins(p.b, mode);
      list.forEach((t, k) => {
        const mat = new THREE.MeshStandardMaterial({ color: tones[t], emissive: tones[t], emissiveIntensity: dark ? 0.9 : 0.35 });
        mat.userData.own = true;
        const pin = new THREE.Group();
        const head = new THREE.Mesh(pinGeo.clone(), mat);
        head.position.y = 0.2;
        const stem = new THREE.Mesh(stemGeo.clone(), mat);
        stem.rotation.x = Math.PI;
        pin.add(head, stem);
        pin.position.x = (k - (list.length - 1) / 2) * 0.42;
        pin.castShadow = true;
        p.pinGroup.add(pin);
      });
    }
    pinGeo.dispose();
    stemGeo.dispose();
  }, [mode, dark, layoutVersion]);

  // ── Lift the hovered home a touch. ──
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    for (const p of world.placed) p.walls.emissive.set(hover === p.b.id ? (dark ? 0x2a2a2a : 0x222222) : 0x000000);
  }, [hover, dark, layoutVersion]);

  if (failed) {
    return (
      <div className={cn("flex items-center justify-center p-6 text-center text-sm text-muted-foreground", className)}>
        This browser can't draw 3D graphics, so the street view is off. Everything here is also on the Properties page.
      </div>
    );
  }

  const showAll = buildings.length <= 8;
  return (
    <div ref={wrapRef} className={cn("relative overflow-hidden", className)}>
      <div className="pointer-events-none absolute inset-0">
        {buildings.map((b) => {
          const visible = showAll || hover === b.id || notable(b, mode);
          const cap = caption(b, mode);
          return (
            <button
              key={b.id}
              ref={(el) => { if (el) labelRefs.current.set(b.id, el); else labelRefs.current.delete(b.id); }}
              type="button"
              tabIndex={-1}
              aria-hidden
              onClick={() => onOpen(b.id)}
              onMouseEnter={() => { hoverRef.current = b.id; setHover(b.id); }}
              onMouseLeave={() => { hoverRef.current = null; setHover(null); }}
              className={cn(
                "absolute left-0 top-0 max-w-[11rem] rounded-md border border-white/10 bg-black/70 px-2 py-1 text-left text-white shadow-lg backdrop-blur-sm transition-opacity duration-200 will-change-transform",
                visible ? "pointer-events-auto" : "pointer-events-none !opacity-0",
                hover === b.id && "ring-2 ring-white/60",
              )}
            >
              <span className="block truncate text-[11px] font-semibold leading-tight">{b.name}</span>
              <span className="flex items-center gap-1 text-[10px] leading-tight text-white/80">
                <span className="size-1.5 shrink-0 rounded-full" style={{ background: TONE_CSS[cap.tone] }} />
                {cap.text}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
