"use client";

import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, RotateCcw, Ruler, Save, Trash2, Upload, X } from 'lucide-react';
import { Language } from "@/lib/orthocore/types";
import { tr } from "@/lib/orthocore/translations";

export const MAX_MODEL3D_TRIANGLES = 1_000_000;

function disposeObject3DTree(root: THREE.Object3D | null | undefined) {
  if (!root) return;
  root.traverse((obj) => {
    const anyObj = obj as THREE.Mesh & THREE.Line;
    if (anyObj.geometry) {
      anyObj.geometry.dispose();
    }
    const mat = anyObj.material;
    const disposeMaterial = (m: THREE.Material) => {
      for (const val of Object.values(m)) {
        if (val && typeof val === 'object' && 'isTexture' in val && (val as THREE.Texture).isTexture) {
          (val as THREE.Texture).dispose();
        }
      }
      m.dispose();
    };
    if (Array.isArray(mat)) {
      mat.forEach((m) => m && disposeMaterial(m));
    } else if (mat) {
      disposeMaterial(mat);
    }
  });
  root.clear();
}

export function validateAndParseStlBuffer(buffer: ArrayBuffer): { geometry: THREE.BufferGeometry; triangleCount: number } {
  if (buffer.byteLength < 16) {
    throw new Error('Invalid STL file: file is empty or truncated.');
  }
  const view = new DataView(buffer);
  const headerAscii = new TextDecoder('ascii').decode(new Uint8Array(buffer, 0, Math.min(256, buffer.byteLength)));
  const hasBinarySizeMatch =
    buffer.byteLength >= 84 && 84 + view.getUint32(80, true) * 50 === buffer.byteLength;

  let triangleCount = 0;
  if (hasBinarySizeMatch) {
    triangleCount = view.getUint32(80, true);
    if (triangleCount <= 0) {
      throw new Error('Invalid binary STL: 0 triangles found.');
    }
    if (triangleCount > MAX_MODEL3D_TRIANGLES) {
      throw new Error(
        `STL mesh exceeds safety limit (${triangleCount.toLocaleString()} > ${MAX_MODEL3D_TRIANGLES.toLocaleString()} triangles). Decimate mesh before import.`,
      );
    }
  } else {
    const trimmed = headerAscii.trimStart();
    if (!trimmed.toLowerCase().startsWith('solid')) {
      throw new Error('Invalid STL file: neither valid binary STL (84 + 50×N bytes) nor valid ASCII STL ("solid" header).');
    }
    const fullText = new TextDecoder('utf-8').decode(buffer);
    const facetMatches = fullText.match(/\bfacet\s+normal\b/gi);
    triangleCount = facetMatches ? facetMatches.length : 0;
    if (triangleCount <= 0 || !/\bvertex\b/i.test(fullText)) {
      throw new Error('Invalid ASCII STL: no valid facets/vertices found.');
    }
    if (triangleCount > MAX_MODEL3D_TRIANGLES) {
      throw new Error(
        `ASCII STL mesh exceeds safety limit (${triangleCount.toLocaleString()} > ${MAX_MODEL3D_TRIANGLES.toLocaleString()} triangles).`,
      );
    }
  }

  const geometry = new STLLoader().parse(buffer);
  const pos = geometry.attributes.position as THREE.BufferAttribute | undefined;
  if (!pos || pos.count < 3) {
    geometry.dispose();
    throw new Error('Parsed STL contains no valid triangle vertices.');
  }
  for (let i = 0; i < Math.min(pos.array.length, 300); i++) {
    if (!Number.isFinite(pos.array[i])) {
      geometry.dispose();
      throw new Error('Corrupted STL geometry: non-finite vertex coordinates detected.');
    }
  }
  return { geometry, triangleCount: Math.floor(pos.count / 3) };
}

export function validateAndParseObjText(text: string): { group: THREE.Group; triangleCount: number } {
  if (!text || text.trim().length < 10) {
    throw new Error('Invalid OBJ file: empty content.');
  }
  let vCount = 0;
  let estTriCount = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimStart();
    if (line.startsWith('v ')) vCount++;
    else if (line.startsWith('f ')) {
      const parts = line.trim().split(/\s+/).length - 1;
      estTriCount += Math.max(1, parts - 2);
      if (estTriCount > MAX_MODEL3D_TRIANGLES) {
        throw new Error(
          `OBJ mesh exceeds safety limit (>${MAX_MODEL3D_TRIANGLES.toLocaleString()} triangles). Decimate mesh before import.`,
        );
      }
    }
  }
  if (vCount < 3 || estTriCount < 1) {
    throw new Error('Invalid OBJ file: missing vertex ("v") or face ("f") definitions.');
  }
  const group = new OBJLoader().parse(text);
  let actualTris = 0;
  group.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const geo = (child as THREE.Mesh).geometry;
      const idx = geo.index;
      const pos = geo.attributes.position;
      if (idx) actualTris += Math.floor(idx.count / 3);
      else if (pos) actualTris += Math.floor(pos.count / 3);
    }
  });
  if (actualTris <= 0 || actualTris > MAX_MODEL3D_TRIANGLES) {
    disposeObject3DTree(group);
    throw new Error(`Invalid or oversized OBJ mesh (${actualTris.toLocaleString()} triangles).`);
  }
  return { group, triangleCount: actualTris };
}

export type ScannerToolMode = 'orbit' | 'caliper' | 'intercanine' | 'intermolar' | 'perimeter' | 'tooth_width';
export type ScannerViewPreset = 'isometric' | 'occlusal_u' | 'occlusal_l' | 'frontal' | 'right' | 'left';

export interface ScannerMeasurementItem {
  id: string;
  kind: Exclude<ScannerToolMode, 'orbit'>;
  fdi?: string;
  labelAr: string;
  labelEn: string;
  valueMm: number;
}

interface Model3DViewerProps {
  open: boolean;
  embedded?: boolean;
  lang: Language;
  initialUrl?: string;
  title?: string;
  onClose?: () => void;
  onSaveMeasurement?: (distMm: number, label: string) => void;
  onToothWidthMeasured?: (fdi: string, widthMm: number) => void;
  onSaveSuite?: (items: ScannerMeasurementItem[], label: string) => void;
}

const FDI_BOLTON_TEETH = [
  '16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26',
  '46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36',
];

const VIEW_TARGETS: Record<ScannerViewPreset, { pos: [number, number, number]; target: [number, number, number] }> = {
  isometric: { pos: [0, 44, 54], target: [0, 0, -2] },
  occlusal_u: { pos: [0, -68, 2], target: [0, 3, -2] },
  occlusal_l: { pos: [0, 68, 2], target: [0, -3, -2] },
  frontal: { pos: [0, 2, 66], target: [0, 0, -2] },
  right: { pos: [-66, 4, 2], target: [0, 0, -2] },
  left: { pos: [66, 4, 2], target: [0, 0, -2] },
};

const _camTargetPos = new THREE.Vector3();
const _camTargetLook = new THREE.Vector3();

function buildDentalArchSingle(isUpper: boolean): THREE.Group {
  const group = new THREE.Group();
  const ySign = isUpper ? 1 : -1;

  const gingivaMat = new THREE.MeshPhysicalMaterial({
    color: isUpper ? 0xd98292 : 0xd37888,
    roughness: 0.48,
    metalness: 0.02,
    clearcoat: 0.25,
  });
  const enamelMat = new THREE.MeshPhysicalMaterial({
    color: 0xf5f1e7,
    roughness: 0.22,
    metalness: 0.02,
    clearcoat: 0.68,
  });

  // Gingival base curve
  const scaleW = isUpper ? 24.5 : 22.8;
  const curvePts: THREE.Vector3[] = [];
  for (let i = -7; i <= 7; i++) {
    const t = i / 7;
    const x = t * scaleW;
    const z = t * t * 24 - 13.5;
    curvePts.push(new THREE.Vector3(x, ySign * 6.8, z));
  }
  const archCurve = new THREE.CatmullRomCurve3(curvePts);
  const gingivaGeo = new THREE.TubeGeometry(archCurve, 48, 4.3, 16, false);
  const gingivaMesh = new THREE.Mesh(gingivaGeo, gingivaMat);
  gingivaMesh.scale.set(1, 0.78, 1);
  group.add(gingivaMesh);

  // Palatal dome or sublingual floor
  if (isUpper) {
    const palateGeo = new THREE.SphereGeometry(19, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.48);
    const palate = new THREE.Mesh(palateGeo, gingivaMat);
    palate.scale.set(0.95, 0.36, 1.05);
    palate.position.set(0, 7.6, -2);
    palate.rotation.x = Math.PI;
    group.add(palate);
  }

  // Realistic dental widths in mm (centered at midline)
  const halfWidths = isUpper
    ? [8.7, 6.6, 7.8, 7.0, 6.8, 10.1] // 1 to 6
    : [5.4, 5.9, 6.8, 7.0, 7.1, 11.0];

  for (const side of [-1, 1]) {
    let arcIdx = 0;
    for (let tIdx = 0; tIdx < halfWidths.length; tIdx++) {
      const w = halfWidths[tIdx];
      arcIdx += w * 0.52;
      const frac = Math.min(1, arcIdx / 47);
      const t = side * frac;
      const x = t * (isUpper ? 23.8 : 22.0);
      const z = frac * frac * 24.5 - 14.2;
      arcIdx += w * 0.52;

      const isMolar = tIdx >= 5;
      const isPremolar = tIdx === 3 || tIdx === 4;
      const h = isMolar ? 6.8 : isPremolar ? 7.6 : 8.8;
      const d = isMolar ? 9.4 : isPremolar ? 7.2 : 5.6;

      const crownGeo = new THREE.BoxGeometry(w * 0.94, h, d * 0.62, 3, 3, 3);
      const pos = crownGeo.attributes.position;
      for (let k = 0; k < pos.count; k++) {
        const py = pos.getY(k);
        // Taper toward occlusal/incisal surface (negative y for upper, positive y for lower)
        const occlusalFactor = isUpper ? (py < 0 ? 0.78 : 1.02) : py > 0 ? 0.78 : 1.02;
        pos.setX(k, pos.getX(k) * occlusalFactor);
        pos.setZ(k, pos.getZ(k) * occlusalFactor);
      }
      crownGeo.computeVertexNormals();
      const tooth = new THREE.Mesh(crownGeo, enamelMat);
      tooth.position.set(x, ySign * (isUpper ? 3.2 : 3.4), z);
      tooth.rotation.y = -Math.atan2(t * 2, 1) * 0.45;
      // Clinical crowding on upper lateral incisor
      if (isUpper && tIdx === 1) {
        tooth.position.z -= 1.25;
        tooth.rotation.y += side * 0.22;
      }
      group.add(tooth);
    }
  }

  return group;
}

export const Model3DViewer: React.FC<Model3DViewerProps> = ({
  open,
  embedded = false,
  lang,
  initialUrl,
  title,
  onClose,
  onSaveMeasurement,
  onToothWidthMeasured,
  onSaveSuite,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const targetGroupRef = useRef<THREE.Group | null>(null);
  const upperGroupRef = useRef<THREE.Group | null>(null);
  const lowerGroupRef = useRef<THREE.Group | null>(null);
  const markersGroupRef = useRef<THREE.Group | null>(null);
  const requestRenderRef = useRef<() => void>(() => {});
  const isSoftwareGlRef = useRef<boolean>(false);

  const [toolMode, setToolMode] = useState<ScannerToolMode>('caliper');
  const [selectedFdi, setSelectedFdi] = useState<string>('11');
  const [archVisibility, setArchVisibility] = useState<'both' | 'upper' | 'lower'>('both');
  const [points, setPoints] = useState<THREE.Vector3[]>([]);
  const [measurements, setMeasurements] = useState<ScannerMeasurementItem[]>([]);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [hasCustomFile, setHasCustomFile] = useState(false);
  const [mmConfirmed, setMmConfirmed] = useState<boolean>(!initialUrl);
  const [meshBoundsUnits, setMeshBoundsUnits] = useState<[number, number, number] | null>(null);
  const [modelError, setModelError] = useState<string>('');
  const [statusNote, setStatusNote] = useState<string>('');

  const toolModeRef = useRef<ScannerToolMode>(toolMode);
  const selectedFdiRef = useRef<string>(selectedFdi);
  const mmConfirmedRef = useRef<boolean>(mmConfirmed);
  const camTransitionRef = useRef<{ active: boolean; pos: THREE.Vector3; target: THREE.Vector3 }>({
    active: false,
    pos: new THREE.Vector3(),
    target: new THREE.Vector3(),
  });

  useEffect(() => {
    toolModeRef.current = toolMode;
    setPoints([]);
    disposeObject3DTree(markersGroupRef.current);
    requestRenderRef.current();
  }, [toolMode]);

  useEffect(() => {
    mmConfirmedRef.current = mmConfirmed;
    if (!mmConfirmed && toolModeRef.current !== 'orbit') {
      setToolMode('orbit');
    }
  }, [mmConfirmed]);

  useEffect(() => {
    selectedFdiRef.current = selectedFdi;
  }, [selectedFdi]);

  useEffect(() => {
    if (upperGroupRef.current) {
      upperGroupRef.current.visible = archVisibility === 'both' || archVisibility === 'upper';
    }
    if (lowerGroupRef.current) {
      lowerGroupRef.current.visible = archVisibility === 'both' || archVisibility === 'lower';
    }
    requestRenderRef.current();
  }, [archVisibility]);

  useEffect(() => {
    if ((!open && !embedded) || !mountRef.current) return;
    const container = mountRef.current;

    const isSoftwareGl = (() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) return true;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
      const gpu = String(gl.getParameter(param));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();
    isSoftwareGlRef.current = isSoftwareGl;

    const width = container.clientWidth || 720;
    const height = container.clientHeight || 480;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x081625);
    scene.fog = new THREE.FogExp2(0x081625, 0.0025);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(38, width / height, 0.1, 1000);
    camera.position.set(0, 44, 54);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const roomEnv = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    disposeObject3DTree(roomEnv);
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight(0xf1f5f9, 0x1a3a5c, 0.95);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff7ed, 1.35);
    key.position.set(40, 65, 45);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0x9ab6d3, 0.55);
    rim.position.set(-45, -30, -35);
    scene.add(rim);

    const grid = new THREE.GridHelper(110, 22, 0x24507c, 0x0d2137);
    grid.position.y = -15;
    scene.add(grid);

    const targetGroup = new THREE.Group();
    scene.add(targetGroup);
    targetGroupRef.current = targetGroup;

    const markersGroup = new THREE.Group();
    scene.add(markersGroup);
    markersGroupRef.current = markersGroup;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0, -2);
    controlsRef.current = controls;

    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTime = performance.now();

    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    };

    const requestRender = () => {
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        renderDirty = false;
        const now = performance.now();
        const delta = Math.min(0.1, (now - lastTime) / 1000);
        lastTime = now;

        if (camTransitionRef.current.active) {
          if (isSoftwareGl) {
            camera.position.copy(camTransitionRef.current.pos);
            controls.target.copy(camTransitionRef.current.target);
            camTransitionRef.current.active = false;
          } else {
            const lambda = 7;
            camera.position.x = THREE.MathUtils.damp(camera.position.x, camTransitionRef.current.pos.x, lambda, delta);
            camera.position.y = THREE.MathUtils.damp(camera.position.y, camTransitionRef.current.pos.y, lambda, delta);
            camera.position.z = THREE.MathUtils.damp(camera.position.z, camTransitionRef.current.pos.z, lambda, delta);
            controls.target.x = THREE.MathUtils.damp(controls.target.x, camTransitionRef.current.target.x, lambda, delta);
            controls.target.y = THREE.MathUtils.damp(controls.target.y, camTransitionRef.current.target.y, lambda, delta);
            controls.target.z = THREE.MathUtils.damp(controls.target.z, camTransitionRef.current.target.z, lambda, delta);
            if (
              camera.position.distanceTo(camTransitionRef.current.pos) < 0.15 &&
              controls.target.distanceTo(camTransitionRef.current.target) < 0.15
            ) {
              camTransitionRef.current.active = false;
            } else {
              renderDirty = true;
            }
          }
        }

        controls.update();
        renderer.render(scene, camera);
        const done = () => {
          renderBusy = false;
          if (renderDirty) requestRender();
        };
        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    };
    requestRenderRef.current = requestRender;

    controls.addEventListener('change', requestRender);
    controls.addEventListener('start', () => {
      camTransitionRef.current.active = false;
    });

    let cancelled = false;
    const loadInitial = async () => {
      setModelError('');
      if (initialUrl && (initialUrl.toLowerCase().endsWith('.stl') || initialUrl.toLowerCase().endsWith('.obj'))) {
        setHasCustomFile(true);
        setMmConfirmed(false);
        setMeasurements([]);
        try {
          const resp = await fetch(initialUrl);
          if (!resp.ok) throw new Error(`HTTP ${resp.status} loading 3D model`);
          const buf = await resp.arrayBuffer();
          if (cancelled) return;
          if (initialUrl.toLowerCase().endsWith('.stl')) {
            const { geometry: geo, triangleCount } = validateAndParseStlBuffer(buf);
            geo.computeVertexNormals();
            geo.center();
            const box = new THREE.Box3().setFromBufferAttribute(geo.attributes.position as THREE.BufferAttribute);
            const sz = box.getSize(new THREE.Vector3());
            setMeshBoundsUnits([Number(sz.x.toFixed(1)), Number(sz.y.toFixed(1)), Number(sz.z.toFixed(1))]);
            const mat = new THREE.MeshPhysicalMaterial({ color: 0xe8edf4, roughness: 0.32, clearcoat: 0.35 });
            targetGroup.add(new THREE.Mesh(geo, mat));
            setStatusNote(`${initialUrl.split('/').pop() || 'STL Scan'} · ${triangleCount.toLocaleString()} tris`);
          } else {
            const text = new TextDecoder().decode(buf);
            const { group: obj, triangleCount } = validateAndParseObjText(text);
            const box = new THREE.Box3().setFromObject(obj);
            const sz = box.getSize(new THREE.Vector3());
            setMeshBoundsUnits([Number(sz.x.toFixed(1)), Number(sz.y.toFixed(1)), Number(sz.z.toFixed(1))]);
            targetGroup.add(obj);
            setStatusNote(`${initialUrl.split('/').pop() || 'OBJ Scan'} · ${triangleCount.toLocaleString()} tris`);
          }
          requestRender();
        } catch (err) {
          if (!cancelled) {
            setModelError(err instanceof Error ? err.message : 'Failed to validate 3D model');
          }
        }
      } else {
        setHasCustomFile(false);
        setMmConfirmed(true);
        setMeshBoundsUnits(null);
        const upper = buildDentalArchSingle(true);
        const lower = buildDentalArchSingle(false);
        upperGroupRef.current = upper;
        lowerGroupRef.current = lower;
        targetGroup.add(upper);
        targetGroup.add(lower);
        setStatusNote(
          tr(
            lang,
            'نموذج مرجعي تركيبي 1:1 (مم مؤكد) — يمكنك رفع ملف STL / OBJ مفحوص (≤ 1,000,000 مثلث)',
            'Synthetic 1:1 Reference Dental Model (mm confirmed) — upload validated .stl/.obj (≤ 1M triangles)',
          ),
        );
        requestRender();
      }
    };
    void loadInitial();

    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();

    const onClick = (ev: MouseEvent) => {
      const mode = toolModeRef.current;
      if (mode === 'orbit' || !mmConfirmedRef.current) return;

      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(mouse, camera);
      const hits = raycaster.intersectObjects(targetGroup.children, true).filter((h) => h.object.visible);
      if (hits.length === 0) return;
      const pt = hits[0].point.clone();

      setPoints((prev) => {
        const isPolyline = mode === 'perimeter';
        const next = isPolyline ? [...prev, pt] : prev.length >= 2 ? [pt] : [...prev, pt];

        disposeObject3DTree(markersGroup);
        for (const p of next) {
          const sphere = new THREE.Mesh(
            new THREE.SphereGeometry(0.55, 14, 14),
            new THREE.MeshBasicMaterial({ color: 0xf5922e }),
          );
          sphere.position.copy(p);
          markersGroup.add(sphere);
        }

        if (next.length >= 2) {
          const lineGeo = new THREE.BufferGeometry().setFromPoints(next);
          const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xf5922e }));
          markersGroup.add(line);

          let dist = 0;
          for (let i = 1; i < next.length; i++) {
            dist += next[i - 1].distanceTo(next[i]);
          }
          const roundedMm = Number(dist.toFixed(1));

          const fdi = selectedFdiRef.current;
          const labelMap: Record<Exclude<ScannerToolMode, 'orbit'>, { ar: string; en: string }> = {
            caliper: { ar: 'قياس مسافة مباشرة', en: 'Direct 3D Caliper' },
            intercanine: { ar: 'العرض بين الأنياب (3-3)', en: 'Intercanine Width (3-3)' },
            intermolar: { ar: 'العرض بين الأضراس (6-6)', en: 'Intermolar Width (6-6)' },
            perimeter: { ar: `محيط القوس (${next.length} نقاط)`, en: `Arch Perimeter (${next.length} pts)` },
            tooth_width: { ar: `عرض السن #${fdi} (لبولتون)`, en: `Tooth #${fdi} Width` },
          };

          if (mode === 'tooth_width' && next.length === 2 && onToothWidthMeasured) {
            onToothWidthMeasured(fdi, roundedMm);
          }

          if (!isPolyline || next.length >= 2) {
            const newItem: ScannerMeasurementItem = {
              id: isPolyline ? 'perimeter-live' : `scan-${Date.now()}`,
              kind: mode,
              fdi: mode === 'tooth_width' ? fdi : undefined,
              labelAr: labelMap[mode].ar,
              labelEn: labelMap[mode].en,
              valueMm: roundedMm,
            };
            setMeasurements((mPrev) => {
              if (isPolyline) {
                return [newItem, ...mPrev.filter((x) => x.id !== 'perimeter-live')];
              }
              return [newItem, ...mPrev];
            });
          }
        }
        requestRender();
        return next;
      });
    };

    renderer.domElement.addEventListener('click', onClick);

    const onResize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        requestRender();
      }
    };
    window.addEventListener('resize', onResize);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      window.removeEventListener('resize', onResize);
      renderer.domElement.removeEventListener('click', onClick);
      disposeObject3DTree(targetGroup);
      disposeObject3DTree(markersGroup);
      disposeObject3DTree(grid);
      envTarget.dispose();
      scene.environment = null;
      controls.dispose();
      renderer.dispose();
    };
  }, [open, embedded, initialUrl, lang]);

  const applyCameraPreset = (preset: ScannerViewPreset) => {
    const spec = VIEW_TARGETS[preset];
    _camTargetPos.set(...spec.pos);
    _camTargetLook.set(...spec.target);
    camTransitionRef.current = {
      active: true,
      pos: _camTargetPos.clone(),
      target: _camTargetLook.clone(),
    };
    requestRenderRef.current();
  };

  const handleLoadLocalModel = async (file: File) => {
    if (!targetGroupRef.current || !markersGroupRef.current) return;
    setModelError('');
    const ext = file.name.toLowerCase();
    if (!ext.endsWith('.stl') && !ext.endsWith('.obj')) {
      setModelError(tr(lang, 'يُسمح بملفات STL أو OBJ فقط.', 'Only .stl and .obj files are supported.'));
      return;
    }

    try {
      const buf = await file.arrayBuffer();
      if (ext.endsWith('.stl')) {
        const { geometry: geo, triangleCount } = validateAndParseStlBuffer(buf);
        disposeObject3DTree(targetGroupRef.current);
        disposeObject3DTree(markersGroupRef.current);
        upperGroupRef.current = null;
        lowerGroupRef.current = null;
        setPoints([]);
        setMeasurements([]);
        setHasCustomFile(true);
        setMmConfirmed(false);

        geo.computeVertexNormals();
        geo.center();
        const box = new THREE.Box3().setFromBufferAttribute(geo.attributes.position as THREE.BufferAttribute);
        const size = box.getSize(new THREE.Vector3());
        setMeshBoundsUnits([Number(size.x.toFixed(1)), Number(size.y.toFixed(1)), Number(size.z.toFixed(1))]);
        const mat = new THREE.MeshPhysicalMaterial({ color: 0xe8edf4, roughness: 0.3, clearcoat: 0.35 });
        targetGroupRef.current.add(new THREE.Mesh(geo, mat));
        setStatusNote(
          `${file.name} · ${triangleCount.toLocaleString()} tris · (${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} units)`,
        );
      } else {
        const text = new TextDecoder().decode(buf);
        const { group: obj, triangleCount } = validateAndParseObjText(text);
        disposeObject3DTree(targetGroupRef.current);
        disposeObject3DTree(markersGroupRef.current);
        upperGroupRef.current = null;
        lowerGroupRef.current = null;
        setPoints([]);
        setMeasurements([]);
        setHasCustomFile(true);
        setMmConfirmed(false);

        const box = new THREE.Box3().setFromObject(obj);
        const size = box.getSize(new THREE.Vector3());
        setMeshBoundsUnits([Number(size.x.toFixed(1)), Number(size.y.toFixed(1)), Number(size.z.toFixed(1))]);
        targetGroupRef.current.add(obj);
        setStatusNote(
          `${file.name} · ${triangleCount.toLocaleString()} tris · (${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} units)`,
        );
      }
      requestRenderRef.current();
    } catch (err) {
      setModelError(err instanceof Error ? err.message : 'Failed to parse 3D file');
    }
  };

  if (!open && !embedded) return null;

  const latestDist = measurements[0]?.valueMm ?? null;

  const viewerBody = (
    <div
      className={`bg-navy-900 text-white border border-navy-800 rounded-xl overflow-hidden flex flex-col ${
        embedded ? 'h-[560px]' : 'w-full max-w-6xl h-[88vh]'
      }`}
    >
      {/* Top Studio Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-navy-800 bg-navy-950/60">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-white truncate">
            {title || tr(lang, 'وحدة قياسات الماسح الضوئي ثلاثي الأبعاد (STL / OBJ)', '3D Intraoral Scanner Measurement Studio')}
          </h3>
          <p className="text-[11px] text-navy-300 truncate">{statusNote}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Quick Camera Views */}
          <div className="hidden md:flex items-center gap-1 bg-navy-900 p-1 rounded-lg border border-navy-800">
            {(
              [
                ['occlusal_u', 'إطباقي علوي', 'Occl U'],
                ['occlusal_l', 'إطباقي سفلي', 'Occl L'],
                ['frontal', 'أمامي', 'Front'],
                ['right', 'يمين', 'Right'],
                ['left', 'يسار', 'Left'],
              ] as Array<[ScannerViewPreset, string, string]>
            ).map(([k, ar, en]) => (
              <button
                key={k}
                type="button"
                onClick={() => applyCameraPreset(k)}
                className="px-2 py-1 text-[11px] rounded text-navy-200 hover:bg-navy-800 hover:text-white whitespace-nowrap"
              >
                {lang === 'ar' ? ar : en}
              </button>
            ))}
          </div>

          {!hasCustomFile && (
            <div className="flex items-center gap-1 bg-navy-900 p-1 rounded-lg border border-navy-800 text-[11px]">
              {(['both', 'upper', 'lower'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setArchVisibility(v)}
                  className={`px-2 py-1 rounded whitespace-nowrap ${
                    archVisibility === v ? 'bg-brand-orange text-navy-950 font-semibold' : 'text-navy-200 hover:text-white'
                  }`}
                >
                  {v === 'both' ? tr(lang, 'الفكين', 'Both') : v === 'upper' ? tr(lang, 'العلوي', 'Upper') : tr(lang, 'السفلي', 'Lower')}
                </button>
              ))}
            </div>
          )}

          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-navy-800 hover:bg-navy-700 border border-navy-700 text-xs font-medium rounded-lg cursor-pointer whitespace-nowrap">
            <Upload className="w-3.5 h-3.5 text-brand-orange" />
            <span>{tr(lang, 'تحميل STL / OBJ', 'Load STL / OBJ')}</span>
            <input
              type="file"
              accept=".stl,.obj"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleLoadLocalModel(f);
              }}
            />
          </label>

          {!embedded && onClose && (
            <button onClick={onClose} className="p-1.5 hover:bg-navy-800 rounded-lg text-navy-300 hover:text-white">
              <X className="w-5 h-5" />
            </button>
          )}
        </div>
      </div>

      {/* Explicit Unit Confirmation Gate & Validation Error Banner */}
      {modelError && (
        <div className="px-4 py-2 bg-rose-950/90 border-b border-rose-700 text-rose-100 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{modelError}</span>
        </div>
      )}
      {hasCustomFile && !mmConfirmed && (
        <div className="px-4 py-2 bg-amber-950/90 border-b border-amber-700 text-amber-100 text-xs flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 text-brand-orange shrink-0" />
            <span>
              {tr(
                lang,
                `ملفات STL/OBJ لا تحمل وحدة قياس داخلية (أبعاد المجسم الخام: ${meshBoundsUnits ? `${meshBoundsUnits[0]}×${meshBoundsUnits[1]}×${meshBoundsUnits[2]}` : '—'} وحدة). أكّد أن 1 وحدة = 1 مم لتفعيل القياس الخطي.`,
                `STL/OBJ files do not embed physical units (raw bounds: ${meshBoundsUnits ? `${meshBoundsUnits[0]}×${meshBoundsUnits[1]}×${meshBoundsUnits[2]}` : '—'} units). Confirm 1 unit = 1 mm before linear measurement.`,
              )}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setMmConfirmed(true)}
            className="inline-flex items-center gap-1 px-3 py-1 bg-brand-orange text-navy-950 font-bold rounded-md text-[11px]"
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{tr(lang, 'تأكيد الوحدة (1 Unit = 1 mm)', 'Confirm Scale (1 Unit = 1 mm)')}</span>
          </button>
        </div>
      )}

      {/* Unobstructed 3D Viewport + Unified Bottom Control Dock */}
      <div className="relative flex-1 bg-navy-950 overflow-hidden">
        <div ref={mountRef} className="w-full h-full" />

        {/* Subtle Top-Start Readout Pill-Free Overlay */}
        {mmConfirmed && measurements.length > 0 && (
          <div className="absolute top-3 start-3 bg-navy-900/95 border border-navy-700 rounded-lg px-3 py-2 text-xs max-w-[260px] space-y-1.5">
            <div className="flex items-center justify-between gap-2 border-b border-navy-800 pb-1">
              <span className="font-semibold text-navy-100">{tr(lang, 'قياسات الماسح المسجلة', 'Scanner Readouts')}</span>
              <button
                type="button"
                onClick={() => setMeasurements([])}
                className="text-navy-400 hover:text-rose-400"
                title={tr(lang, 'مسح', 'Clear')}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
            <div className="max-h-32 overflow-y-auto space-y-1">
              {measurements.slice(0, 6).map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-navy-200 truncate">{lang === 'ar' ? item.labelAr : item.labelEn}</span>
                  <span className="font-mono tabular-nums font-bold text-brand-orange shrink-0">{item.valueMm} mm</span>
                </div>
              ))}
            </div>
            {onSaveSuite && (
              <button
                type="button"
                onClick={() => onSaveSuite(measurements, tr(lang, 'تحليل قياسات الماسح الضوئي 3D', '3D Intraoral Scanner Measurements'))}
                className="w-full inline-flex items-center justify-center gap-1 py-1.5 px-2 bg-brand-orange hover:bg-accent-400 text-navy-950 font-semibold rounded text-[11px]"
              >
                <Save className="w-3 h-3" />
                <span>{tr(lang, 'حفظ جميع القياسات بملف المريض', 'Save Scanner Suite')}</span>
              </button>
            )}
          </div>
        )}

        {/* Unified Collapsible Bottom Control Dock */}
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 w-[min(920px,96%)] flex flex-col items-center">
          <button
            type="button"
            onClick={() => setDockCollapsed((v) => !v)}
            className="mb-1 inline-flex items-center gap-1 px-2.5 py-0.5 bg-navy-900 border border-navy-700 rounded-t-lg text-[10px] text-navy-200 hover:text-white"
          >
            {dockCollapsed ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            <span>{dockCollapsed ? tr(lang, 'إظهار الأدوات', 'Show Tools') : tr(lang, 'إخفاء', 'Hide')}</span>
          </button>

          {!dockCollapsed && (
            <div className="w-full bg-navy-900/95 border border-navy-700 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 shadow-xl">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    ['orbit', 'تدوير حر', 'Orbit'],
                    ['caliper', 'فرجار 3D', '2-Pt Caliper'],
                    ['tooth_width', 'عرض سن لبولتون', 'Tooth → Bolton'],
                    ['intercanine', 'بين الأنياب 3-3', 'Intercanine'],
                    ['intermolar', 'بين الأضراس 6-6', 'Intermolar'],
                    ['perimeter', 'محيط القوس', 'Arch Perimeter'],
                  ] as Array<[ScannerToolMode, string, string]>
                ).map(([mId, ar, en]) => {
                  const disabledTool = mId !== 'orbit' && !mmConfirmed;
                  return (
                    <button
                      key={mId}
                      type="button"
                      disabled={disabledTool}
                      onClick={() => setToolMode(mId)}
                      title={
                        disabledTool
                          ? tr(lang, 'يرجى تأكيد أن وحدة الملف 1 مم أولاً', 'Confirm 1 unit = 1 mm scale first')
                          : undefined
                      }
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-lg transition-colors whitespace-nowrap disabled:opacity-40 ${
                        toolMode === mId
                          ? 'bg-brand-orange text-navy-950 font-semibold'
                          : 'bg-navy-800 text-navy-200 hover:bg-navy-700'
                      }`}
                    >
                      <Ruler className="w-3 h-3" />
                      <span>{lang === 'ar' ? ar : en}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                {toolMode === 'tooth_width' && mmConfirmed && (
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-navy-300 text-[11px]">FDI:</span>
                    <select
                      value={selectedFdi}
                      onChange={(e) => setSelectedFdi(e.target.value)}
                      className="px-2 py-1 bg-navy-800 border border-navy-700 rounded text-xs font-mono text-white"
                    >
                      {FDI_BOLTON_TEETH.map((fdi) => (
                        <option key={fdi} value={fdi}>
                          #{fdi}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {mmConfirmed && latestDist !== null && onSaveMeasurement && !onSaveSuite && (
                  <button
                    type="button"
                    onClick={() => onSaveMeasurement(latestDist, tr(lang, 'قياس نموذج ثلاثي الأبعاد', '3D Scanner Measurement'))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-brand-orange text-navy-950 font-semibold rounded-lg text-[11px]"
                  >
                    <Save className="w-3 h-3" />
                    <span>{latestDist} mm · {tr(lang, 'حفظ', 'Save')}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setPoints([]);
                    disposeObject3DTree(markersGroupRef.current);
                    applyCameraPreset('isometric');
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-navy-800 hover:bg-navy-700 text-[11px] text-navy-200 rounded-lg"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'ضبط', 'Reset')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (embedded) return viewerBody;

  return (
    <div className="fixed inset-0 z-50 bg-navy-950/85 flex items-center justify-center p-4">
      {viewerBody}
    </div>
  );
};
