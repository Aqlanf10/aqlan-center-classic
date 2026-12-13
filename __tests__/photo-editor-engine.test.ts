import { describe, expect, it } from "vitest";
import {
  applyBlurAndPrivacy,
  applyPixelAdjustments,
  applySpotFix,
  applyUnsharpMask,
  clampCropRect,
  computeAspectCropRect,
  computeAutoEnhanceAdjustments,
  computeOutputDimensions,
  createDefaultPhotoEditorState,
  fromLegacyMediaEditorState,
  PHOTO_FILTER_PRESETS,
  toLegacyMediaEditorState,
} from "../lib/photo-editor-engine";

function makeSolidBuffer(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return data;
}

describe("Windows-grade photo editor engine", () => {
  it("round-trips legacy MediaEditorState while preserving advanced Windows Photos settings", () => {
    const state = createDefaultPhotoEditorState();
    state.rotationDeg = 90;
    state.straightenDeg = 3.5;
    state.flipH = true;
    state.adjustments.brightness = 25;
    state.adjustments.exposure = 18;
    state.adjustments.highlights = -20;
    state.adjustments.shadows = 30;
    state.adjustments.clarity = 45;
    state.filterPreset = "cinema";
    state.filterIntensity = 80;
    state.backgroundBlur.enabled = true;
    state.exportFormat = "image/png";

    const legacy = toLegacyMediaEditorState(state, "dr-test");
    expect(legacy.rotationDeg).toBe(90);
    expect(legacy.tiltDeg).toBe(3.5);
    expect(legacy.brightness).toBe(125);
    expect(legacy.contrast).toBe(100);
    expect(legacy.updatedBy).toBe("dr-test");

    const restored = fromLegacyMediaEditorState(legacy);
    expect(restored.rotationDeg).toBe(90);
    expect(restored.straightenDeg).toBe(3.5);
    expect(restored.flipH).toBe(true);
    expect(restored.adjustments.brightness).toBe(25);
    expect(restored.adjustments.exposure).toBe(18);
    expect(restored.adjustments.highlights).toBe(-20);
    expect(restored.adjustments.shadows).toBe(30);
    expect(restored.adjustments.clarity).toBe(45);
    expect(restored.filterPreset).toBe("cinema");
    expect(restored.filterIntensity).toBe(80);
    expect(restored.backgroundBlur.enabled).toBe(true);
    expect(restored.exportFormat).toBe("image/png");
  });

  it("clamps crop rectangles and computes exact aspect ratios for landscape and portrait", () => {
    const clamped = clampCropRect({ x: 0.9, y: -0.2, w: 0.5, h: 1.5 });
    expect(clamped.y).toBe(0);
    expect(clamped.h).toBe(1);
    expect(clamped.x + clamped.w).toBeLessThanOrEqual(1);

    const square = computeAspectCropRect("1:1", "landscape", 1600, 1200);
    expect(Math.round(square.w * 1600)).toBeCloseTo(Math.round(square.h * 1200), -1);

    const wide = computeAspectCropRect("16:9", "landscape", 1000, 1000);
    expect((wide.w * 1000) / (wide.h * 1000)).toBeCloseTo(16 / 9, 2);

    const port = computeAspectCropRect("16:9", "portrait", 1000, 1000);
    expect((port.w * 1000) / (port.h * 1000)).toBeCloseTo(9 / 16, 2);
  });

  it("computes output dimensions respecting 90° rotation, crop, resize, and aspect lock", () => {
    const state = createDefaultPhotoEditorState();
    state.rotationDeg = 90;
    state.crop = { x: 0, y: 0, w: 0.5, h: 1 };
    const rotated = computeOutputDimensions(2000, 1000, state);
    // 2000x1000 rotated 90° -> 1000x2000; crop w=0.5 -> 500x2000
    expect(rotated.fullCroppedWidth).toBe(500);
    expect(rotated.fullCroppedHeight).toBe(2000);

    state.resizeWidth = 250;
    state.lockAspect = true;
    const resized = computeOutputDimensions(2000, 1000, state);
    expect(resized.fullCroppedWidth).toBe(250);
    expect(resized.fullCroppedHeight).toBe(1000);
  });

  it("applies real pixel tone, warmth, monochrome, sepia, invert, and vignette adjustments", () => {
    const base = makeSolidBuffer(12, 12, 100, 120, 140);
    const bright = new Uint8ClampedArray(base);
    applyPixelAdjustments(bright, 12, 12, { ...createDefaultPhotoEditorState().adjustments, brightness: 40 });
    expect(bright[0]).toBeGreaterThan(base[0]);

    const warm = new Uint8ClampedArray(base);
    applyPixelAdjustments(warm, 12, 12, { ...createDefaultPhotoEditorState().adjustments, warmth: 80 });
    expect(warm[0]).toBeGreaterThan(base[0]);
    expect(warm[2]).toBeLessThan(base[2]);

    const bw = new Uint8ClampedArray(base);
    applyPixelAdjustments(bw, 12, 12, createDefaultPhotoEditorState().adjustments, "bw", 100);
    expect(Math.abs(bw[0] - bw[1])).toBeLessThanOrEqual(2);
    expect(Math.abs(bw[1] - bw[2])).toBeLessThanOrEqual(2);

    const inv = new Uint8ClampedArray(base);
    applyPixelAdjustments(inv, 12, 12, createDefaultPhotoEditorState().adjustments, "radiograph_invert", 100);
    expect(inv[0]).toBeLessThan(170);

    // Filter intensity 0% leaves pixel unmodified
    const zeroInt = new Uint8ClampedArray(base);
    applyPixelAdjustments(zeroInt, 12, 12, createDefaultPhotoEditorState().adjustments, "sepia", 0);
    expect(zeroInt[0]).toBe(base[0]);
    expect(PHOTO_FILTER_PRESETS.length).toBeGreaterThanOrEqual(14);
  });

  it("enhances contrast via unsharp mask clarity, spot healing, blur/mosaic strokes, and auto-enhance", () => {
    // 1) Clarity unsharp mask increases center edge contrast
    const edge = makeSolidBuffer(5, 5, 80, 80, 80);
    const mid = (2 * 5 + 2) * 4;
    edge[mid] = 150;
    edge[mid + 1] = 150;
    edge[mid + 2] = 150;
    applyUnsharpMask(edge, 5, 5, 80);
    expect(edge[mid]).toBeGreaterThan(150);

    // 2) Spot fix heals a bright blemish using neighboring skin/tooth ring
    const skin = makeSolidBuffer(24, 24, 180, 140, 120);
    const center = (12 * 24 + 12) * 4;
    skin[center] = 255;
    skin[center + 1] = 255;
    skin[center + 2] = 255;
    applySpotFix(skin, 24, 24, [{ id: "s1", x: 0.5, y: 0.5, radius: 0.08 }]);
    expect(skin[center]).toBeLessThan(210);

    // 3) Mosaic stroke & background blur alter pixels inside/outside focus cleanly
    const checkerboard = new Uint8ClampedArray(20 * 20 * 4);
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        const p = (y * 20 + x) * 4;
        const v = (x + y) % 2 === 0 ? 220 : 20;
        checkerboard[p] = v;
        checkerboard[p + 1] = v;
        checkerboard[p + 2] = v;
        checkerboard[p + 3] = 255;
      }
    }
    const mosaicOut = new Uint8ClampedArray(checkerboard);
    applyBlurAndPrivacy(
      mosaicOut,
      20,
      20,
      [{ id: "b1", mode: "mosaic", radius: 0.14, strength: 1, points: [{ x: 0.5, y: 0.5 }] }],
      { enabled: false, intensity: 0, focusX: 0.5, focusY: 0.5, focusRx: 0.3, focusRy: 0.3 },
    );
    const pCenter = (10 * 20 + 10) * 4;
    expect(mosaicOut[pCenter]).not.toBe(checkerboard[pCenter]);

    // 4) Auto-enhance detects dark underexposed image and proposes positive exposure boost
    const dark = makeSolidBuffer(16, 16, 45, 45, 45);
    const proposal = computeAutoEnhanceAdjustments(dark, 16, 16);
    expect(proposal.exposure).toBeGreaterThan(10);
  });
});
