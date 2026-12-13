import type { AnnotationItem, MediaEditorState } from "@/lib/orthocore/types";

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type AspectPreset = "free" | "original" | "1:1" | "3:2" | "4:3" | "5:4" | "7:5" | "16:9" | "16:10";
export type AspectOrientation = "landscape" | "portrait";
export type ExportFormat = "image/jpeg" | "image/png" | "image/webp";

export interface PhotoAdjustments {
  brightness: number; // -100..100
  exposure: number; // -100..100
  contrast: number; // -100..100
  highlights: number; // -100..100
  shadows: number; // -100..100
  vignette: number; // 0..100
  saturation: number; // -100..100
  warmth: number; // -100..100
  tint: number; // -100..100
  clarity: number; // 0..100
}

export type PhotoFilterPresetId =
  | "original"
  | "auto"
  | "warm"
  | "cool"
  | "vivid"
  | "cinema"
  | "vintage"
  | "sepia"
  | "bw"
  | "noir"
  | "soft"
  | "dramatic"
  | "radiograph_crisp"
  | "radiograph_invert";

export interface RetouchSpot {
  id: string;
  x: number;
  y: number;
  radius: number;
}

export interface BlurStroke {
  id: string;
  mode: "blur" | "mosaic";
  radius: number;
  strength: number;
  points: Array<{ x: number; y: number }>;
}

export interface BackgroundBlurConfig {
  enabled: boolean;
  intensity: number; // 0..100
  focusX: number; // 0..1
  focusY: number; // 0..1
  focusRx: number; // 0.08..0.6
  focusRy: number; // 0.08..0.6
}

export interface PhotoEditorState {
  crop: CropRect;
  aspectPreset: AspectPreset;
  aspectOrientation: AspectOrientation;
  rotationDeg: number; // 0 | 90 | 180 | 270
  straightenDeg: number; // -45..45
  flipH: boolean;
  flipV: boolean;
  resizeWidth: number | null;
  resizeHeight: number | null;
  lockAspect: boolean;
  adjustments: PhotoAdjustments;
  filterPreset: PhotoFilterPresetId;
  filterIntensity: number; // 0..100
  annotations: AnnotationItem[];
  retouchSpots: RetouchSpot[];
  blurStrokes: BlurStroke[];
  backgroundBlur: BackgroundBlurConfig;
  anonymizeBar: { enabled: boolean; yPct: number; hPct: number };
  exportFormat: ExportFormat;
  exportQuality: number; // 0.6..1.0
}

export interface FilterPresetMeta {
  id: PhotoFilterPresetId;
  nameAr: string;
  nameEn: string;
  adjustments: Partial<PhotoAdjustments>;
  mode?: "sepia" | "bw" | "noir" | "cinema" | "vintage" | "invert";
}

export const DEFAULT_ADJUSTMENTS: PhotoAdjustments = {
  brightness: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  vignette: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  clarity: 0,
};

export const PHOTO_FILTER_PRESETS: readonly FilterPresetMeta[] = [
  { id: "original", nameAr: "الأصل", nameEn: "Original", adjustments: {} },
  { id: "auto", nameAr: "تحسين تلقائي", nameEn: "Auto Enhance", adjustments: { contrast: 14, shadows: 12, highlights: -8, saturation: 10, clarity: 15 } },
  { id: "warm", nameAr: "دافئ", nameEn: "Warm", adjustments: { warmth: 32, brightness: 6, saturation: 12 } },
  { id: "cool", nameAr: "بارد", nameEn: "Cool", adjustments: { warmth: -32, tint: -8, contrast: 8 } },
  { id: "vivid", nameAr: "حيوي", nameEn: "Vivid", adjustments: { saturation: 38, contrast: 18, clarity: 18 } },
  { id: "cinema", nameAr: "سينمائي", nameEn: "Cinema", adjustments: { contrast: 20, shadows: -12, saturation: -10 }, mode: "cinema" },
  { id: "vintage", nameAr: "كلاسيكي", nameEn: "Vintage", adjustments: { contrast: -10, saturation: -24, warmth: 18 }, mode: "vintage" },
  { id: "sepia", nameAr: "بني قديم", nameEn: "Sepia", adjustments: {}, mode: "sepia" },
  { id: "bw", nameAr: "أبيض وأسود", nameEn: "B&W", adjustments: { contrast: 12 }, mode: "bw" },
  { id: "noir", nameAr: "نوار", nameEn: "Noir", adjustments: { contrast: 42, shadows: -18, vignette: 24 }, mode: "noir" },
  { id: "soft", nameAr: "ناعم", nameEn: "Soft", adjustments: { brightness: 12, contrast: -14, shadows: 16, saturation: -8 } },
  { id: "dramatic", nameAr: "درامي", nameEn: "Dramatic", adjustments: { contrast: 34, shadows: -18, highlights: -16, saturation: -14, clarity: 36, vignette: 28 } },
  { id: "radiograph_crisp", nameAr: "أشعة حادة", nameEn: "X-Ray Crisp", adjustments: { contrast: 32, shadows: 14, highlights: -18, clarity: 48 }, mode: "bw" },
  { id: "radiograph_invert", nameAr: "عكس الأشعة", nameEn: "X-Ray Invert", adjustments: { contrast: 18, clarity: 22 }, mode: "invert" },
] as const;

export const ASPECT_PRESET_LABELS: ReadonlyArray<{ id: AspectPreset; ar: string; en: string; ratio: [number, number] | null }> = [
  { id: "free", ar: "حر", en: "Free", ratio: null },
  { id: "original", ar: "الأصل", en: "Original", ratio: null },
  { id: "1:1", ar: "1:1", en: "1:1", ratio: [1, 1] },
  { id: "3:2", ar: "3:2", en: "3:2", ratio: [3, 2] },
  { id: "4:3", ar: "4:3", en: "4:3", ratio: [4, 3] },
  { id: "5:4", ar: "5:4", en: "5:4", ratio: [5, 4] },
  { id: "7:5", ar: "7:5", en: "7:5", ratio: [7, 5] },
  { id: "16:9", ar: "16:9", en: "16:9", ratio: [16, 9] },
  { id: "16:10", ar: "16:10", en: "16:10", ratio: [16, 10] },
];

export function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

export function createDefaultPhotoEditorState(): PhotoEditorState {
  return {
    crop: { x: 0, y: 0, w: 1, h: 1 },
    aspectPreset: "free",
    aspectOrientation: "landscape",
    rotationDeg: 0,
    straightenDeg: 0,
    flipH: false,
    flipV: false,
    resizeWidth: null,
    resizeHeight: null,
    lockAspect: true,
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    filterPreset: "original",
    filterIntensity: 100,
    annotations: [],
    retouchSpots: [],
    blurStrokes: [],
    backgroundBlur: {
      enabled: false,
      intensity: 55,
      focusX: 0.5,
      focusY: 0.5,
      focusRx: 0.28,
      focusRy: 0.34,
    },
    anonymizeBar: { enabled: false, yPct: 24, hPct: 10 },
    exportFormat: "image/jpeg",
    exportQuality: 0.92,
  };
}

export function clonePhotoEditorState(state: PhotoEditorState): PhotoEditorState {
  return JSON.parse(JSON.stringify(state)) as PhotoEditorState;
}

export function fromLegacyMediaEditorState(legacy?: MediaEditorState | null): PhotoEditorState {
  const base = createDefaultPhotoEditorState();
  if (!legacy) return base;
  const adv = legacy.advanced && typeof legacy.advanced === "object" ? (legacy.advanced as Partial<PhotoEditorState>) : null;
  const normalizedRot = ((((legacy.rotationDeg ?? 0) % 360) + 360) % 360);
  const quadRot = Math.round(normalizedRot / 90) * 90 % 360;
  return {
    ...base,
    ...(adv ? {
      aspectPreset: adv.aspectPreset ?? base.aspectPreset,
      aspectOrientation: adv.aspectOrientation ?? base.aspectOrientation,
      flipH: Boolean(adv.flipH),
      flipV: Boolean(adv.flipV),
      resizeWidth: typeof adv.resizeWidth === "number" && adv.resizeWidth > 0 ? adv.resizeWidth : null,
      resizeHeight: typeof adv.resizeHeight === "number" && adv.resizeHeight > 0 ? adv.resizeHeight : null,
      lockAspect: adv.lockAspect ?? true,
      filterPreset: adv.filterPreset ?? "original",
      filterIntensity: typeof adv.filterIntensity === "number" ? clamp(adv.filterIntensity, 0, 100) : 100,
      retouchSpots: Array.isArray(adv.retouchSpots) ? adv.retouchSpots : [],
      blurStrokes: Array.isArray(adv.blurStrokes) ? adv.blurStrokes : [],
      backgroundBlur: adv.backgroundBlur ? { ...base.backgroundBlur, ...adv.backgroundBlur } : base.backgroundBlur,
      exportFormat: adv.exportFormat ?? "image/jpeg",
      exportQuality: typeof adv.exportQuality === "number" ? clamp(adv.exportQuality, 0.5, 1) : 0.92,
    } : {}),
    crop: legacy.crop ? clampCropRect(legacy.crop) : base.crop,
    rotationDeg: quadRot,
    straightenDeg: clamp(typeof legacy.tiltDeg === "number" ? legacy.tiltDeg : 0, -45, 45),
    adjustments: {
      ...base.adjustments,
      ...(adv?.adjustments ? adv.adjustments : {}),
      brightness: clamp((legacy.brightness ?? 100) - 100, -100, 100),
      contrast: clamp((legacy.contrast ?? 100) - 100, -100, 100),
    },
    anonymizeBar: legacy.anonymizeBar ? { ...legacy.anonymizeBar } : base.anonymizeBar,
    annotations: Array.isArray(legacy.annotations) ? legacy.annotations.map((a) => ({ ...a })) : [],
  };
}

export function toLegacyMediaEditorState(state: PhotoEditorState, updatedBy?: string): MediaEditorState {
  const { crop, straightenDeg, rotationDeg, adjustments, anonymizeBar, annotations, ...advanced } = state;
  return {
    rotationDeg,
    tiltDeg: straightenDeg,
    brightness: Math.round(100 + adjustments.brightness),
    contrast: Math.round(100 + adjustments.contrast),
    crop: clampCropRect(crop),
    anonymizeBar: { ...anonymizeBar },
    annotations: annotations.map((a) => ({ ...a })),
    advanced: { ...advanced, adjustments },
    updatedAt: new Date().toISOString(),
    ...(updatedBy ? { updatedBy } : {}),
  };
}

export function clampCropRect(rect: CropRect): CropRect {
  const w = clamp(Number.isFinite(rect.w) ? rect.w : 1, 0.05, 1);
  const h = clamp(Number.isFinite(rect.h) ? rect.h : 1, 0.05, 1);
  const x = clamp(Number.isFinite(rect.x) ? rect.x : 0, 0, Math.max(0, 1 - w));
  const y = clamp(Number.isFinite(rect.y) ? rect.y : 0, 0, Math.max(0, 1 - h));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export function getOrientedBaseDimensions(sourceW: number, sourceH: number, rotationDeg: number): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(sourceW || 800));
  const safeH = Math.max(1, Math.round(sourceH || 600));
  const norm = ((Math.round(rotationDeg / 90) * 90) % 360 + 360) % 360;
  return norm === 90 || norm === 270 ? { width: safeH, height: safeW } : { width: safeW, height: safeH };
}

export function getAspectNumericRatio(
  preset: AspectPreset,
  orientation: AspectOrientation,
  orientedW: number,
  orientedH: number,
): number | null {
  if (preset === "free") return null;
  let r: number;
  if (preset === "original") {
    r = orientedW / Math.max(1, orientedH);
    if (orientation === "portrait" && r > 1) r = 1 / r;
    if (orientation === "landscape" && r < 1) r = 1 / r;
    return r;
  }
  const found = ASPECT_PRESET_LABELS.find((p) => p.id === preset);
  if (!found?.ratio) return null;
  const [a, b] = found.ratio;
  r = a / b;
  return orientation === "portrait" && a !== b ? b / a : r;
}

export function computeAspectCropRect(
  preset: AspectPreset,
  orientation: AspectOrientation,
  orientedW: number,
  orientedH: number,
  currentRect?: CropRect,
): CropRect {
  const ratio = getAspectNumericRatio(preset, orientation, orientedW, orientedH);
  if (ratio === null) return clampCropRect(currentRect ?? { x: 0, y: 0, w: 1, h: 1 });
  const base = currentRect ? clampCropRect(currentRect) : { x: 0, y: 0, w: 1, h: 1 };
  const centerX = base.x + base.w / 2;
  const centerY = base.y + base.h / 2;
  const imgRatio = orientedW / Math.max(1, orientedH);
  // In normalized canvas coords, w * orientedW / (h * orientedH) === ratio => w / h = ratio / imgRatio
  const normRatio = ratio / imgRatio;
  let w = base.w;
  let h = w / normRatio;
  if (h > base.h) {
    h = base.h;
    w = h * normRatio;
  }
  if (w > 1) {
    w = 1;
    h = w / normRatio;
  }
  if (h > 1) {
    h = 1;
    w = h * normRatio;
  }
  const x = clamp(centerX - w / 2, 0, Math.max(0, 1 - w));
  const y = clamp(centerY - h / 2, 0, Math.max(0, 1 - h));
  return clampCropRect({ x, y, w, h });
}

export function computeOutputDimensions(
  sourceW: number,
  sourceH: number,
  state: PhotoEditorState,
  options?: { applyCrop?: boolean; maxDim?: number },
): { width: number; height: number; fullCroppedWidth: number; fullCroppedHeight: number } {
  const oriented = getOrientedBaseDimensions(sourceW, sourceH, state.rotationDeg);
  const crop = options?.applyCrop === false ? { x: 0, y: 0, w: 1, h: 1 } : clampCropRect(state.crop);
  const croppedW = Math.max(1, Math.round(oriented.width * crop.w));
  const croppedH = Math.max(1, Math.round(oriented.height * crop.h));

  let outW = croppedW;
  let outH = croppedH;
  if (options?.applyCrop !== false) {
    if (state.resizeWidth && state.resizeHeight) {
      outW = clamp(Math.round(state.resizeWidth), 16, 8000);
      outH = clamp(Math.round(state.resizeHeight), 16, 8000);
    } else if (state.resizeWidth) {
      outW = clamp(Math.round(state.resizeWidth), 16, 8000);
      outH = state.lockAspect ? Math.max(1, Math.round((croppedH * outW) / croppedW)) : croppedH;
    } else if (state.resizeHeight) {
      outH = clamp(Math.round(state.resizeHeight), 16, 8000);
      outW = state.lockAspect ? Math.max(1, Math.round((croppedW * outH) / croppedH)) : croppedW;
    }
  }

  let renderW = outW;
  let renderH = outH;
  if (options?.maxDim && Math.max(renderW, renderH) > options.maxDim) {
    const scale = options.maxDim / Math.max(renderW, renderH);
    renderW = Math.max(1, Math.round(renderW * scale));
    renderH = Math.max(1, Math.round(renderH * scale));
  }
  return {
    width: renderW,
    height: renderH,
    fullCroppedWidth: outW,
    fullCroppedHeight: outH,
  };
}

export function computeAutoEnhanceAdjustments(data: Uint8ClampedArray, width: number, height: number): Partial<PhotoAdjustments> {
  const total = Math.max(1, width * height);
  const hist = new Uint32Array(256);
  let chromaSum = 0;
  const stride = Math.max(1, Math.floor(total / 25000));
  let sampled = 0;

  for (let i = 0; i < total; i += stride) {
    const p = i * 4;
    if (data[p + 3] === 0) continue;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = clamp(Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b), 0, 255);
    hist[lum]++;
    chromaSum += Math.max(r, g, b) - Math.min(r, g, b);
    sampled++;
  }
  if (sampled === 0) return {};

  let acc = 0;
  let p02 = 0;
  let p50 = 128;
  let p98 = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc / sampled >= 0.02 && p02 === 0) p02 = v;
    if (acc / sampled >= 0.5 && p50 === 128) p50 = v;
    if (acc / sampled >= 0.98) {
      p98 = v;
      break;
    }
  }

  const range = Math.max(12, p98 - p02);
  const contrastDelta = clamp(Math.round(((220 - range) / 220) * 42), -10, 32);
  const exposureDelta = clamp(Math.round(((126 - p50) / 128) * 35), -24, 24);
  const shadowsDelta = p02 < 24 ? clamp(Math.round((24 - p02) * 0.7), 0, 22) : 0;
  const highlightsDelta = p98 > 240 ? clamp(Math.round((240 - p98) * 0.8), -22, 0) : 0;
  const avgChroma = chromaSum / sampled;
  const saturationDelta = avgChroma > 6 && avgChroma < 55 ? 12 : 6;

  return {
    exposure: exposureDelta,
    contrast: contrastDelta,
    shadows: shadowsDelta,
    highlights: highlightsDelta,
    saturation: saturationDelta,
    clarity: 12,
  };
}

function mergeEffectiveAdjustments(adj: PhotoAdjustments, presetId: PhotoFilterPresetId, intensity: number): {
  eff: PhotoAdjustments;
  mode: FilterPresetMeta["mode"];
  blend: number;
} {
  const preset = PHOTO_FILTER_PRESETS.find((p) => p.id === presetId) ?? PHOTO_FILTER_PRESETS[0];
  const blend = clamp(intensity, 0, 100) / 100;
  if (preset.id === "original" || blend === 0) {
    return { eff: { ...adj }, mode: undefined, blend: 0 };
  }
  const pa = preset.adjustments;
  const eff: PhotoAdjustments = {
    brightness: clamp(adj.brightness + (pa.brightness ?? 0) * blend, -100, 100),
    exposure: clamp(adj.exposure + (pa.exposure ?? 0) * blend, -100, 100),
    contrast: clamp(adj.contrast + (pa.contrast ?? 0) * blend, -100, 100),
    highlights: clamp(adj.highlights + (pa.highlights ?? 0) * blend, -100, 100),
    shadows: clamp(adj.shadows + (pa.shadows ?? 0) * blend, -100, 100),
    vignette: clamp(adj.vignette + (pa.vignette ?? 0) * blend, 0, 100),
    saturation: clamp(adj.saturation + (pa.saturation ?? 0) * blend, -100, 100),
    warmth: clamp(adj.warmth + (pa.warmth ?? 0) * blend, -100, 100),
    tint: clamp(adj.tint + (pa.tint ?? 0) * blend, -100, 100),
    clarity: clamp(adj.clarity + (pa.clarity ?? 0) * blend, 0, 100),
  };
  return { eff, mode: preset.mode, blend };
}

export function getEffectiveClarity(adjustments: PhotoAdjustments, filterPreset: PhotoFilterPresetId, filterIntensity: number): number {
  const { eff } = mergeEffectiveAdjustments(adjustments, filterPreset, filterIntensity);
  return eff.clarity;
}

export function applyPixelAdjustments(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  adjustments: PhotoAdjustments,
  filterPreset: PhotoFilterPresetId = "original",
  filterIntensity = 100,
): void {
  const { eff, mode, blend } = mergeEffectiveAdjustments(adjustments, filterPreset, filterIntensity);
  const hasTone =
    eff.brightness !== 0 ||
    eff.exposure !== 0 ||
    eff.contrast !== 0 ||
    eff.highlights !== 0 ||
    eff.shadows !== 0 ||
    eff.saturation !== 0 ||
    eff.warmth !== 0 ||
    eff.tint !== 0 ||
    eff.vignette !== 0 ||
    Boolean(mode && blend > 0);
  if (!hasTone) return;

  const expMul = Math.pow(2, eff.exposure / 65);
  const brightOffset = eff.brightness * 1.1;
  const contrastFactor = Math.pow((eff.contrast + 100) / 100, 1.35);
  const satMul = 1 + eff.saturation / 100;
  const warmShift = eff.warmth * 0.45;
  const tintShift = eff.tint * 0.45;
  const shadowGain = eff.shadows * 0.65;
  const highlightGain = eff.highlights * 0.65;
  const vigStrength = (eff.vignette / 100) * 0.72;
  const halfW = width / 2;
  const halfH = height / 2;
  const invMaxR2 = 1 / Math.max(1, halfW * halfW + halfH * halfH);

  for (let y = 0; y < height; y++) {
    const dy = y - halfH;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (data[idx + 3] === 0) continue;

      let r = data[idx] * expMul + brightOffset;
      let g = data[idx + 1] * expMul + brightOffset;
      let b = data[idx + 2] * expMul + brightOffset;

      // Shadow / highlight tonal recovery
      const luma = clamp((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255, 0, 1);
      if (shadowGain !== 0) {
        const sw = (1 - luma) * (1 - luma);
        const sd = shadowGain * sw;
        r += sd;
        g += sd;
        b += sd;
      }
      if (highlightGain !== 0) {
        const hw = luma * luma;
        const hd = highlightGain * hw;
        r += hd;
        g += hd;
        b += hd;
      }

      // Contrast
      if (eff.contrast !== 0) {
        r = (r - 127.5) * contrastFactor + 127.5;
        g = (g - 127.5) * contrastFactor + 127.5;
        b = (b - 127.5) * contrastFactor + 127.5;
      }

      // Temperature (warmth) & Tint
      r += warmShift + tintShift * 0.35;
      g -= tintShift * 0.65;
      b -= warmShift - tintShift * 0.35;

      // Saturation
      if (eff.saturation !== 0) {
        const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = gray + (r - gray) * satMul;
        g = gray + (g - gray) * satMul;
        b = gray + (b - gray) * satMul;
      }

      // Filter mode blending
      if (mode && blend > 0) {
        let mr = r;
        let mg = g;
        let mb = b;
        if (mode === "sepia") {
          mr = 0.393 * r + 0.769 * g + 0.189 * b;
          mg = 0.349 * r + 0.686 * g + 0.168 * b;
          mb = 0.272 * r + 0.534 * g + 0.131 * b;
        } else if (mode === "bw" || mode === "noir") {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          mr = lum;
          mg = lum;
          mb = lum;
        } else if (mode === "vintage") {
          mr = r * 0.94 + 14;
          mg = g * 0.92 + 10;
          mb = b * 0.84 + 18;
        } else if (mode === "cinema") {
          const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          if (lum < 0.45) {
            mg += 6;
            mb += 14;
          } else {
            mr += 14;
            mg += 5;
            mb -= 6;
          }
        } else if (mode === "invert") {
          mr = 255 - clamp(r, 0, 255);
          mg = 255 - clamp(g, 0, 255);
          mb = 255 - clamp(b, 0, 255);
        }
        r = r + (mr - r) * blend;
        g = g + (mg - g) * blend;
        b = b + (mb - b) * blend;
      }

      // Vignette
      if (vigStrength > 0) {
        const dx = x - halfW;
        const r2Norm = (dx * dx + dy * dy) * invMaxR2;
        const factor = clamp(1 - vigStrength * r2Norm * r2Norm, 0.22, 1);
        r *= factor;
        g *= factor;
        b *= factor;
      }

      data[idx] = clamp(Math.round(r), 0, 255);
      data[idx + 1] = clamp(Math.round(g), 0, 255);
      data[idx + 2] = clamp(Math.round(b), 0, 255);
    }
  }
}

export function applyUnsharpMask(data: Uint8ClampedArray, width: number, height: number, clarity: number): void {
  if (clarity <= 0 || width < 3 || height < 3) return;
  const amount = (clamp(clarity, 0, 100) / 100) * 1.45;
  const src = new Uint8ClampedArray(data);
  const rowStride = width * 4;

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * rowStride + x * 4;
      if (src[i + 3] === 0) continue;
      for (let c = 0; c < 3; c++) {
        const blur =
          (src[i - rowStride - 4 + c] +
            2 * src[i - rowStride + c] +
            src[i - rowStride + 4 + c] +
            2 * src[i - 4 + c] +
            4 * src[i + c] +
            2 * src[i + 4 + c] +
            src[i + rowStride - 4 + c] +
            2 * src[i + rowStride + c] +
            src[i + rowStride + 4 + c]) /
          16;
        data[i + c] = clamp(Math.round(src[i + c] + (src[i + c] - blur) * amount), 0, 255);
      }
    }
  }
}

export function applySpotFix(data: Uint8ClampedArray, width: number, height: number, spots: RetouchSpot[]): void {
  if (!spots.length || width < 4 || height < 4) return;
  const minDim = Math.min(width, height);
  for (const spot of spots) {
    const cx = clamp(spot.x, 0, 1) * width;
    const cy = clamp(spot.y, 0, 1) * height;
    const r = Math.max(3, Math.round(clamp(spot.radius, 0.004, 0.12) * minDim));
    const outerR = Math.round(r * 1.55);
    const x0 = Math.max(0, Math.floor(cx - outerR));
    const x1 = Math.min(width - 1, Math.ceil(cx + outerR));
    const y0 = Math.max(0, Math.floor(cy - outerR));
    const y1 = Math.min(height - 1, Math.ceil(cy + outerR));

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;
    const r2 = r * r;
    const outerR2 = outerR * outerR;

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 >= r2 && d2 <= outerR2) {
          const p = (y * width + x) * 4;
          sumR += data[p];
          sumG += data[p + 1];
          sumB += data[p + 2];
          count++;
        }
      }
    }
    if (count === 0) continue;
    const avgR = sumR / count;
    const avgG = sumG / count;
    const avgB = sumB / count;

    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(height - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(width - 1, Math.ceil(cx + r)); x++) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 > r2) continue;
        const t = Math.pow(1 - Math.sqrt(d2) / r, 0.65);
        const p = (y * width + x) * 4;
        data[p] = clamp(Math.round(data[p] * (1 - t) + avgR * t), 0, 255);
        data[idxOffset(p, 1)] = clamp(Math.round(data[p + 1] * (1 - t) + avgG * t), 0, 255);
        data[idxOffset(p, 2)] = clamp(Math.round(data[p + 2] * (1 - t) + avgB * t), 0, 255);
      }
    }
  }
}

function idxOffset(p: number, offset: number): number {
  return p + offset;
}

function boxBlurRgba(src: Uint8ClampedArray, width: number, height: number, radius: number): Uint8ClampedArray {
  const r = clamp(Math.round(radius), 1, 24);
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  const windowSize = r * 2 + 1;

  for (let y = 0; y < height; y++) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    const row = y * width;
    for (let k = -r; k <= r; k++) {
      const px = clamp(k, 0, width - 1);
      const p = (row + px) * 4;
      sr += src[p];
      sg += src[p + 1];
      sb += src[p + 2];
    }
    for (let x = 0; x < width; x++) {
      const dst = (row + x) * 4;
      tmp[dst] = Math.round(sr / windowSize);
      tmp[dst + 1] = Math.round(sg / windowSize);
      tmp[dst + 2] = Math.round(sb / windowSize);
      tmp[dst + 3] = src[dst + 3];

      const remIdx = (row + clamp(x - r, 0, width - 1)) * 4;
      const addIdx = (row + clamp(x + r + 1, 0, width - 1)) * 4;
      sr += src[addIdx] - src[remIdx];
      sg += src[addIdx + 1] - src[remIdx + 1];
      sb += src[addIdx + 2] - src[remIdx + 2];
    }
  }

  for (let x = 0; x < width; x++) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    for (let k = -r; k <= r; k++) {
      const py = clamp(k, 0, height - 1);
      const p = (py * width + x) * 4;
      sr += tmp[p];
      sg += tmp[p + 1];
      sb += tmp[p + 2];
    }
    for (let y = 0; y < height; y++) {
      const dst = (y * width + x) * 4;
      out[dst] = Math.round(sr / windowSize);
      out[dst + 1] = Math.round(sg / windowSize);
      out[dst + 2] = Math.round(sb / windowSize);
      out[dst + 3] = tmp[dst + 3];

      const remIdx = (clamp(y - r, 0, height - 1) * width + x) * 4;
      const addIdx = (clamp(y + r + 1, 0, height - 1) * width + x) * 4;
      sr += tmp[addIdx] - tmp[remIdx];
      sg += tmp[addIdx + 1] - tmp[remIdx + 1];
      sb += tmp[addIdx + 2] - tmp[remIdx + 2];
    }
  }
  return out;
}

function pointToSegmentDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 <= 1e-6) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = clamp(((px - ax) * vx + (py - ay) * vy) / len2, 0, 1);
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

export function applyBlurAndPrivacy(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  blurStrokes: BlurStroke[],
  backgroundBlur: BackgroundBlurConfig,
): void {
  if (!backgroundBlur.enabled && blurStrokes.length === 0) return;

  if (backgroundBlur.enabled && backgroundBlur.intensity > 0) {
    const blurRadius = Math.max(2, Math.round((backgroundBlur.intensity / 100) * 14));
    const pass1 = boxBlurRgba(data, width, height, blurRadius);
    const blurred = boxBlurRgba(pass1, width, height, Math.max(2, Math.round(blurRadius * 0.7)));
    const fx = backgroundBlur.focusX * width;
    const fy = backgroundBlur.focusY * height;
    const rx = Math.max(8, backgroundBlur.focusRx * width);
    const ry = Math.max(8, backgroundBlur.focusRy * height);

    for (let y = 0; y < height; y++) {
      const ny = (y - fy) / ry;
      for (let x = 0; x < width; x++) {
        const nx = (x - fx) / rx;
        const d = Math.sqrt(nx * nx + ny * ny);
        if (d <= 0.85) continue;
        const blend = d >= 1.35 ? 1 : (d - 0.85) / 0.5;
        const p = (y * width + x) * 4;
        data[p] = Math.round(data[p] * (1 - blend) + blurred[p] * blend);
        data[p + 1] = Math.round(data[p + 1] * (1 - blend) + blurred[p + 1] * blend);
        data[p + 2] = Math.round(data[p + 2] * (1 - blend) + blurred[p + 2] * blend);
      }
    }
  }

  if (blurStrokes.length > 0) {
    const minDim = Math.min(width, height);
    const hasBlurMode = blurStrokes.some((s) => s.mode === "blur" && s.points.length > 0);
    const blurredFull = hasBlurMode ? boxBlurRgba(boxBlurRgba(data, width, height, 8), width, height, 6) : null;

    for (const stroke of blurStrokes) {
      if (stroke.points.length === 0) continue;
      const rad = Math.max(4, Math.round(clamp(stroke.radius, 0.008, 0.14) * minDim));
      const rad2 = rad * rad;
      const pts = stroke.points.map((pt) => ({ x: clamp(pt.x, 0, 1) * width, y: clamp(pt.y, 0, 1) * height }));
      let minX = width - 1;
      let maxX = 0;
      let minY = height - 1;
      let maxY = 0;
      for (const pt of pts) {
        minX = Math.min(minX, Math.floor(pt.x - rad));
        maxX = Math.max(maxX, Math.ceil(pt.x + rad));
        minY = Math.min(minY, Math.floor(pt.y - rad));
        maxY = Math.max(maxY, Math.ceil(pt.y + rad));
      }
      minX = Math.max(0, minX);
      maxX = Math.min(width - 1, maxX);
      minY = Math.max(0, minY);
      maxY = Math.min(height - 1, maxY);

      if (stroke.mode === "blur" && blurredFull) {
        const strength = clamp(stroke.strength, 0.2, 1);
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            let hit = false;
            if (pts.length === 1) {
              hit = (x - pts[0].x) * (x - pts[0].x) + (y - pts[0].y) * (y - pts[0].y) <= rad2;
            } else {
              for (let s = 1; s < pts.length; s++) {
                if (pointToSegmentDistSq(x, y, pts[s - 1].x, pts[s - 1].y, pts[s].x, pts[s].y) <= rad2) {
                  hit = true;
                  break;
                }
              }
            }
            if (!hit) continue;
            const p = (y * width + x) * 4;
            data[p] = Math.round(data[p] * (1 - strength) + blurredFull[p] * strength);
            data[p + 1] = Math.round(data[p + 1] * (1 - strength) + blurredFull[p + 1] * strength);
            data[p + 2] = Math.round(data[p + 2] * (1 - strength) + blurredFull[p + 2] * strength);
          }
        }
      } else if (stroke.mode === "mosaic") {
        const blockSize = clamp(Math.round(rad * 0.45 * clamp(stroke.strength, 0.4, 1)), 6, 32);
        const snap = new Uint8ClampedArray(data);
        for (let by = Math.floor(minY / blockSize) * blockSize; by <= maxY; by += blockSize) {
          for (let bx = Math.floor(minX / blockSize) * blockSize; bx <= maxX; bx += blockSize) {
            const cx = Math.min(width - 1, bx + blockSize / 2);
            const cy = Math.min(height - 1, by + blockSize / 2);
            let hit = false;
            if (pts.length === 1) {
              hit = (cx - pts[0].x) * (cx - pts[0].x) + (cy - pts[0].y) * (cy - pts[0].y) <= rad2;
            } else {
              for (let s = 1; s < pts.length; s++) {
                if (pointToSegmentDistSq(cx, cy, pts[s - 1].x, pts[s - 1].y, pts[s].x, pts[s].y) <= rad2) {
                  hit = true;
                  break;
                }
              }
            }
            if (!hit) continue;
            let sr = 0;
            let sg = 0;
            let sb = 0;
            let cnt = 0;
            const endY = Math.min(height, by + blockSize);
            const endX = Math.min(width, bx + blockSize);
            for (let y = Math.max(0, by); y < endY; y++) {
              for (let x = Math.max(0, bx); x < endX; x++) {
                const p = (y * width + x) * 4;
                sr += snap[p];
                sg += snap[p + 1];
                sb += snap[p + 2];
                cnt++;
              }
            }
            if (cnt === 0) continue;
            const ar = Math.round(sr / cnt);
            const ag = Math.round(sg / cnt);
            const ab = Math.round(sb / cnt);
            for (let y = Math.max(0, by); y < endY; y++) {
              for (let x = Math.max(0, bx); x < endX; x++) {
                const p = (y * width + x) * 4;
                data[p] = ar;
                data[p + 1] = ag;
                data[p + 2] = ab;
              }
            }
          }
        }
      }
    }
  }
}

export function drawAnnotationsOnContext(
  ctx: CanvasRenderingContext2D,
  targetW: number,
  targetH: number,
  annotations: AnnotationItem[],
  draftAnnotation?: AnnotationItem | null,
): void {
  const list = draftAnnotation ? [...annotations, draftAnnotation] : annotations;
  for (const ann of list) {
    ctx.save();
    const sw = clamp(ann.strokeWidth ?? 3, 1, 36);
    ctx.strokeStyle = ann.color;
    ctx.fillStyle = ann.color;
    ctx.lineWidth = sw;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (typeof ann.opacity === "number") {
      ctx.globalAlpha = clamp(ann.opacity, 0.05, 1);
    } else if (ann.type === "highlighter") {
      ctx.globalAlpha = 0.38;
    }

    const x1 = ann.x1 * targetW;
    const y1 = ann.y1 * targetH;
    const x2 = (ann.x2 ?? ann.x1) * targetW;
    const y2 = (ann.y2 ?? ann.y1) * targetH;

    if (ann.type === "freehand" || ann.type === "highlighter") {
      const pts = ann.points && ann.points.length > 0 ? ann.points : [{ x: ann.x1, y: ann.y1 }];
      if (ann.type === "highlighter") {
        ctx.lineWidth = Math.max(sw * 3, 12);
      }
      ctx.beginPath();
      ctx.moveTo(pts[0].x * targetW, pts[0].y * targetH);
      for (let i = 1; i < pts.length; i++) {
        const prev = pts[i - 1];
        const curr = pts[i];
        const mx = ((prev.x + curr.x) / 2) * targetW;
        const my = ((prev.y + curr.y) / 2) * targetH;
        ctx.quadraticCurveTo(prev.x * targetW, prev.y * targetH, mx, my);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last.x * targetW, last.y * targetH);
      ctx.stroke();
    } else if (ann.type === "point") {
      ctx.beginPath();
      ctx.arc(x1, y1, Math.max(4, sw * 1.6), 0, Math.PI * 2);
      ctx.fill();
    } else if (ann.type === "rect") {
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      ctx.strokeRect(rx, ry, Math.abs(x2 - x1), Math.abs(y2 - y1));
    } else if (ann.type === "ellipse") {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = Math.max(2, Math.abs(x2 - x1) / 2);
      const ry = Math.max(2, Math.abs(y2 - y1) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (ann.type === "angle" && ann.x3 != null && ann.y3 != null) {
      const x3 = ann.x3 * targetW;
      const y3 = ann.y3 * targetH;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.lineTo(x3, y3);
      ctx.stroke();
      const v1x = x1 - x2;
      const v1y = y1 - y2;
      const v2x = x3 - x2;
      const v2y = y3 - y2;
      const denom = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
      if (denom > 1e-4) {
        const cosA = clamp((v1x * v2x + v1y * v2y) / denom, -1, 1);
        const deg = Math.round((Math.acos(cosA) * 180) / Math.PI);
        ctx.font = 'bold 14px "IBM Plex Sans Arabic", sans-serif';
        ctx.fillText(`${deg}°`, x2 + 8, y2 - 8);
      }
    } else if (ann.type === "line" || ann.type === "arrow") {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (ann.type === "arrow") {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = Math.max(10, sw * 3.4);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
    } else if (ann.type === "text" && ann.text) {
      const fs = clamp(ann.fontSize ?? 18, 11, 56);
      ctx.font = `bold ${fs}px "IBM Plex Sans Arabic", sans-serif`;
      const metrics = ctx.measureText(ann.text);
      const padX = 7;
      const boxH = Math.round(fs * 1.45);
      ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
      ctx.fillRect(x1 - padX, y1 - fs - 2, metrics.width + padX * 2, boxH);
      ctx.fillStyle = ann.color;
      ctx.fillText(ann.text, x1, y1);
    }
    ctx.restore();
  }
}

export function renderPhotoToCanvas(
  canvas: HTMLCanvasElement,
  sourceImage: HTMLImageElement,
  state: PhotoEditorState,
  options?: {
    previewMaxDim?: number;
    applyCrop?: boolean;
    draftAnnotation?: AnnotationItem | null;
    showOriginal?: boolean;
  },
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const srcW = sourceImage.naturalWidth || sourceImage.width || 800;
  const srcH = sourceImage.naturalHeight || sourceImage.height || 600;
  const applyCrop = options?.showOriginal ? false : options?.applyCrop !== false;
  const dims = computeOutputDimensions(srcW, srcH, state, {
    applyCrop,
    maxDim: options?.previewMaxDim,
  });

  canvas.width = dims.width;
  canvas.height = dims.height;
  ctx.clearRect(0, 0, dims.width, dims.height);
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, dims.width, dims.height);

  if (options?.showOriginal) {
    ctx.drawImage(sourceImage, 0, 0, dims.width, dims.height);
    return;
  }

  // First render full oriented/straightened/flipped base at preview scale
  const oriented = getOrientedBaseDimensions(srcW, srcH, state.rotationDeg);
  const scaleFactor = dims.width / Math.max(1, oriented.width * (applyCrop ? clampCropRect(state.crop).w : 1));
  const fullW = Math.max(1, Math.round(oriented.width * scaleFactor));
  const fullH = Math.max(1, Math.round(oriented.height * scaleFactor));

  const workCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
  if (!workCanvas) {
    ctx.drawImage(sourceImage, 0, 0, dims.width, dims.height);
    return;
  }
  workCanvas.width = fullW;
  workCanvas.height = fullH;
  const wCtx = workCanvas.getContext("2d");
  if (!wCtx) return;

  wCtx.fillStyle = "#0f172a";
  wCtx.fillRect(0, 0, fullW, fullH);
  wCtx.save();
  wCtx.translate(fullW / 2, fullH / 2);
  const totalRad = ((state.rotationDeg + state.straightenDeg) * Math.PI) / 180;
  wCtx.rotate(totalRad);
  wCtx.scale(state.flipH ? -1 : 1, state.flipV ? -1 : 1);
  // Subtle auto-zoom during straightening so rotated corners avoid harsh clipping when tilted slightly
  if (Math.abs(state.straightenDeg) > 0.1) {
    const absRad = (Math.abs(state.straightenDeg) * Math.PI) / 180;
    const fillScale = Math.min(1.45, Math.cos(absRad) + Math.sin(absRad) * (Math.max(srcW, srcH) / Math.max(1, Math.min(srcW, srcH))));
    wCtx.scale(fillScale, fillScale);
  }
  const baseDrawW = srcW * scaleFactor;
  const baseDrawH = srcH * scaleFactor;
  wCtx.drawImage(sourceImage, -baseDrawW / 2, -baseDrawH / 2, baseDrawW, baseDrawH);
  wCtx.restore();

  // Crop onto output canvas (or full frame if applyCrop is false, e.g. Crop tab)
  if (applyCrop) {
    const crop = clampCropRect(state.crop);
    ctx.drawImage(
      workCanvas,
      crop.x * fullW,
      crop.y * fullH,
      crop.w * fullW,
      crop.h * fullH,
      0,
      0,
      dims.width,
      dims.height,
    );
  } else {
    ctx.drawImage(workCanvas, 0, 0, dims.width, dims.height);
  }

  // Pixel pipeline: Spot Fix -> Light/Color/Filter/Vignette -> Clarity -> Blur/Mosaic/BgBlur
  const effectiveClarity = getEffectiveClarity(state.adjustments, state.filterPreset, state.filterIntensity);
  const needsPixelPass =
    state.retouchSpots.length > 0 ||
    state.blurStrokes.length > 0 ||
    state.backgroundBlur.enabled ||
    state.filterPreset !== "original" ||
    effectiveClarity > 0 ||
    Object.values(state.adjustments).some((v) => v !== 0);

  if (needsPixelPass && typeof ctx.getImageData === "function" && typeof ctx.putImageData === "function") {
    try {
      const imgData = ctx.getImageData(0, 0, dims.width, dims.height);
      applySpotFix(imgData.data, dims.width, dims.height, state.retouchSpots);
      applyPixelAdjustments(
        imgData.data,
        dims.width,
        dims.height,
        state.adjustments,
        state.filterPreset,
        state.filterIntensity,
      );
      if (effectiveClarity > 0) {
        applyUnsharpMask(imgData.data, dims.width, dims.height, effectiveClarity);
      }
      applyBlurAndPrivacy(
        imgData.data,
        dims.width,
        dims.height,
        state.blurStrokes,
        state.backgroundBlur,
      );
      ctx.putImageData(imgData, 0, 0);
    } catch {
      // Fallback for headless/mock canvas without full ImageData implementation
    }
  }

  // Clinical anonymization eye-bar
  if (state.anonymizeBar.enabled) {
    const barY = (state.anonymizeBar.yPct / 100) * dims.height;
    const barH = (state.anonymizeBar.hPct / 100) * dims.height;
    ctx.fillStyle = "#020617";
    ctx.fillRect(0, barY, dims.width, barH);
  }

  // Vector markup layer on top
  drawAnnotationsOnContext(ctx, dims.width, dims.height, state.annotations, options?.draftAnnotation);
}
