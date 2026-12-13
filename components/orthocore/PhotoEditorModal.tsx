"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clinicTodayYmd } from "@/lib/clinicZone";
import {
  Contrast,
  Crop,
  Download,
  Eye,
  LayoutGrid,
  PenTool,
  Redo2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Undo2,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { AnnotationItem, Language, MediaEditorState, MediaRecord } from "@/lib/orthocore/types";
import { tr } from "@/lib/orthocore/translations";
import { api } from "@/lib/orthocore/clientApi";
import {
  applyPixelAdjustments,
  clamp,
  clonePhotoEditorState,
  computeAspectCropRect,
  computeAutoEnhanceAdjustments,
  computeOutputDimensions,
  createDefaultPhotoEditorState,
  fromLegacyMediaEditorState,
  getOrientedBaseDimensions,
  PHOTO_FILTER_PRESETS,
  renderPhotoToCanvas,
  toLegacyMediaEditorState,
  type AspectOrientation,
  type AspectPreset,
  type BlurStroke,
  type CropRect,
  type ExportFormat,
  type PhotoEditorState,
  type PhotoFilterPresetId,
} from "@/lib/photo-editor-engine";
import { CropOverlay } from "./photo-editor/CropOverlay";
import {
  AdjustInspectorPanel,
  CropInspectorPanel,
  FilterInspectorPanel,
  MarkupInspectorPanel,
  RetouchInspectorPanel,
  type MarkupTool,
  type RetouchTool,
  type StudioTab,
} from "./photo-editor/EditorInspectorPanels";

export interface CustomSavePayload {
  dataUrl: string;
  blob: Blob;
  mimeType: string;
  filename: string;
  eyeAreaMasked: boolean;
  state: PhotoEditorState;
}

interface PhotoEditorModalProps {
  open: boolean;
  media: MediaRecord | null;
  allMedia: MediaRecord[];
  lang: Language;
  onClose: () => void;
  onSaveDerived: (derivedMedia: MediaRecord, updatedOriginalEditorState?: MediaEditorState) => void;
  onCustomSave?: (payload: CustomSavePayload) => Promise<void>;
  allowCollage?: boolean;
}

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(",");
  const mimeMatch = /data:([^;]+);base64/.exec(parts[0] || "");
  const mime = mimeMatch?.[1] || "image/jpeg";
  const binStr = typeof atob === "function" ? atob(parts[1] || "") : "";
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function exportExtensionFor(fmt: ExportFormat): string {
  if (fmt === "image/png") return "png";
  if (fmt === "image/webp") return "webp";
  return "jpg";
}

function generateFilterThumbnails(img: HTMLImageElement): Record<string, string> {
  if (typeof document === "undefined") return {};
  const thumbW = 96;
  const thumbH = 64;
  const out: Record<string, string> = {};
  const baseCanvas = document.createElement("canvas");
  baseCanvas.width = thumbW;
  baseCanvas.height = thumbH;
  const bCtx = baseCanvas.getContext("2d");
  if (!bCtx || typeof bCtx.getImageData !== "function") return {};
  bCtx.drawImage(img, 0, 0, thumbW, thumbH);
  const baseImgData = bCtx.getImageData(0, 0, thumbW, thumbH);

  const work = document.createElement("canvas");
  work.width = thumbW;
  work.height = thumbH;
  const wCtx = work.getContext("2d");
  if (!wCtx || typeof wCtx.putImageData !== "function") return {};

  const zeroAdj = createDefaultPhotoEditorState().adjustments;
  for (const preset of PHOTO_FILTER_PRESETS) {
    try {
      const copy = new Uint8ClampedArray(baseImgData.data);
      applyPixelAdjustments(copy, thumbW, thumbH, zeroAdj, preset.id, 100);
      const nextImg = wCtx.createImageData(thumbW, thumbH);
      nextImg.data.set(copy);
      wCtx.putImageData(nextImg, 0, 0);
      out[preset.id] = work.toDataURL("image/jpeg", 0.72);
    } catch {
      // Ignore thumbnail generation error in headless mocks
    }
  }
  return out;
}

const PhotoEditorWorkspace: React.FC<{
  media: MediaRecord;
  allMedia: MediaRecord[];
  lang: Language;
  onClose: () => void;
  onSaveDerived: (derivedMedia: MediaRecord, updatedOriginalEditorState?: MediaEditorState) => void;
  onCustomSave?: (payload: CustomSavePayload) => Promise<void>;
  allowCollage: boolean;
}> = ({ media, allMedia, lang, onClose, onSaveDerived, onCustomSave, allowCollage }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const originalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedImageRef = useRef<HTMLImageElement | null>(null);
  const dragBaselineRef = useRef<PhotoEditorState | null>(null);
  const activeDraftRef = useRef<{
    mode: "markup" | "retouch";
    points: Array<{ x: number; y: number }>;
    startX: number;
    startY: number;
  } | null>(null);

  const [imageReady, setImageReady] = useState<{ src: string; w: number; h: number } | null>(null);
  const [imageError, setImageError] = useState(false);
  const [state, setState] = useState<PhotoEditorState>(() => fromLegacyMediaEditorState(media.editorState));
  const [undoStack, setUndoStack] = useState<PhotoEditorState[]>([]);
  const [redoStack, setRedoStack] = useState<PhotoEditorState[]>([]);
  const [activeTab, setActiveTab] = useState<StudioTab>("adjust");

  // Markup state
  const [markupTool, setMarkupTool] = useState<MarkupTool>("select");
  const [markupColor, setMarkupColor] = useState("#f43f5e");
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [markupOpacity, setMarkupOpacity] = useState(1);
  const [fontSize, setFontSize] = useState(18);
  const [textInput, setTextInput] = useState("");
  const [draftAnnotation, setDraftAnnotation] = useState<AnnotationItem | null>(null);
  const [anglePoints, setAnglePoints] = useState<Array<{ x: number; y: number }>>([]);

  // Retouch brush state
  const [retouchTool, setRetouchTool] = useState<RetouchTool>("spot");
  const [brushRadius, setBrushRadius] = useState(0.03);
  const [brushStrength, setBrushStrength] = useState(0.85);
  const [draftBlurStroke, setDraftBlurStroke] = useState<BlurStroke | null>(null);

  // Viewport & compare
  const [zoomMode, setZoomMode] = useState<"fit" | number>("fit");
  const [compareMode, setCompareMode] = useState<"off" | "original" | "split">("off");
  const [splitPct, setSplitPct] = useState(50);
  const [filterThumbs, setFilterThumbs] = useState<Record<string, string>>({});

  // Save & collage state
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [collageMode, setCollageMode] = useState(false);
  const [collageIds, setCollageIds] = useState<string[]>(() =>
    allMedia
      .filter((m) => m.mediaKind === "photo" || m.mediaKind === "radiograph")
      .slice(0, 4)
      .map((m) => m.id),
  );

  // Load source image once per media URL
  useEffect(() => {
    let active = true;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!active) return;
      loadedImageRef.current = img;
      setImageError(false);
      setImageReady({
        src: media.originalUrl,
        w: img.naturalWidth || img.width || 800,
        h: img.naturalHeight || img.height || 600,
      });
      setFilterThumbs(generateFilterThumbnails(img));
    };
    img.onerror = () => {
      if (!active) return;
      loadedImageRef.current = null;
      setImageError(true);
    };
    img.src = media.originalUrl;
    return () => {
      active = false;
    };
  }, [media.originalUrl]);

  const commitState = useCallback((next: PhotoEditorState) => {
    setState((prev) => {
      const snap = dragBaselineRef.current ?? clonePhotoEditorState(prev);
      dragBaselineRef.current = null;
      setUndoStack((u) => [...u.slice(-29), snap]);
      setRedoStack([]);
      return clonePhotoEditorState(next);
    });
  }, []);

  const previewState = useCallback((next: PhotoEditorState) => {
    setState((prev) => {
      if (!dragBaselineRef.current) {
        dragBaselineRef.current = clonePhotoEditorState(prev);
      }
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((u) => {
      if (u.length === 0) return u;
      const previous = u[u.length - 1];
      setState((current) => {
        setRedoStack((r) => [...r.slice(-29), clonePhotoEditorState(current)]);
        return previous;
      });
      return u.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((r) => {
      if (r.length === 0) return r;
      const next = r[r.length - 1];
      setState((current) => {
        setUndoStack((u) => [...u.slice(-29), clonePhotoEditorState(current)]);
        return next;
      });
      return r.slice(0, -1);
    });
  }, []);

  // Keyboard shortcuts (Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        if (e.key === "Escape") onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
      } else if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleRedo, handleUndo, onClose]);

  const effectiveRenderState = useMemo<PhotoEditorState>(() => {
    if (!draftBlurStroke) return state;
    return { ...state, blurStrokes: [...state.blurStrokes, draftBlurStroke] };
  }, [draftBlurStroke, state]);

  // Render preview canvas with requestAnimationFrame throttling
  useEffect(() => {
    if (collageMode || !imageReady || !loadedImageRef.current || !canvasRef.current) return;
    const img = loadedImageRef.current;
    const canvas = canvasRef.current;
    const raf = window.requestAnimationFrame(() => {
      renderPhotoToCanvas(canvas, img, effectiveRenderState, {
        previewMaxDim: 1100,
        applyCrop: activeTab !== "crop" || compareMode !== "off",
        draftAnnotation,
        showOriginal: compareMode === "original",
      });
      if (compareMode === "split" && originalCanvasRef.current) {
        renderPhotoToCanvas(originalCanvasRef.current, img, effectiveRenderState, {
          previewMaxDim: 1100,
          applyCrop: false,
          showOriginal: true,
        });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTab, collageMode, compareMode, draftAnnotation, effectiveRenderState, imageReady]);

  const orientedDims = useMemo(
    () => getOrientedBaseDimensions(imageReady?.w ?? 800, imageReady?.h ?? 600, state.rotationDeg),
    [imageReady, state.rotationDeg],
  );

  const outputDims = useMemo(
    () =>
      computeOutputDimensions(imageReady?.w ?? 800, imageReady?.h ?? 600, state, {
        applyCrop: true,
      }),
    [imageReady, state],
  );

  const handleAutoEnhance = () => {
    const img = loadedImageRef.current;
    if (!img || typeof document === "undefined") {
      commitState({
        ...state,
        adjustments: { ...state.adjustments, contrast: 16, shadows: 14, highlights: -8, clarity: 15, saturation: 10 },
      });
      return;
    }
    try {
      const sample = document.createElement("canvas");
      sample.width = 240;
      sample.height = 180;
      const sCtx = sample.getContext("2d");
      if (sCtx && typeof sCtx.getImageData === "function") {
        sCtx.drawImage(img, 0, 0, 240, 180);
        const imgData = sCtx.getImageData(0, 0, 240, 180);
        const delta = computeAutoEnhanceAdjustments(imgData.data, 240, 180);
        commitState({
          ...state,
          adjustments: { ...state.adjustments, ...delta },
        });
        return;
      }
    } catch {
      // Fallback below
    }
    commitState({
      ...state,
      adjustments: { ...state.adjustments, contrast: 16, shadows: 14, highlights: -8, clarity: 15, saturation: 10 },
    });
  };

  const eraseNearestAt = (nx: number, ny: number) => {
    let bestAnnIdx = -1;
    let bestAnnDist = 0.055;
    state.annotations.forEach((ann, idx) => {
      const pts = ann.points && ann.points.length > 0 ? ann.points : [{ x: ann.x1, y: ann.y1 }, ...(ann.x2 != null && ann.y2 != null ? [{ x: ann.x2, y: ann.y2 }] : [])];
      for (const p of pts) {
        const d = Math.hypot(p.x - nx, p.y - ny);
        if (d < bestAnnDist) {
          bestAnnDist = d;
          bestAnnIdx = idx;
        }
      }
    });
    if (bestAnnIdx >= 0) {
      commitState({
        ...state,
        annotations: state.annotations.filter((_, i) => i !== bestAnnIdx),
      });
    }
  };

  const normalizedCoords = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((e.clientY - rect.top) / rect.height, 0, 1),
    };
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (compareMode !== "off") return;
    const pt = normalizedCoords(e);
    if (!pt) return;

    if (activeTab === "retouch" && retouchTool !== "none") {
      if (retouchTool === "spot") {
        commitState({
          ...state,
          retouchSpots: [...state.retouchSpots, { id: `spot-${Date.now()}`, x: pt.x, y: pt.y, radius: brushRadius }],
        });
        return;
      }
      e.currentTarget.setPointerCapture?.(e.pointerId);
      activeDraftRef.current = { mode: "retouch", points: [pt], startX: pt.x, startY: pt.y };
      setDraftBlurStroke({
        id: `blur-${Date.now()}`,
        mode: retouchTool,
        radius: brushRadius,
        strength: brushStrength,
        points: [pt],
      });
      return;
    }

    if (activeTab !== "markup" || markupTool === "select") return;

    if (markupTool === "eraser") {
      eraseNearestAt(pt.x, pt.y);
      return;
    }
    if (markupTool === "point") {
      commitState({
        ...state,
        annotations: [
          ...state.annotations,
          { id: `ann-${Date.now()}`, type: "point", x1: pt.x, y1: pt.y, strokeWidth, opacity: markupOpacity, color: markupColor },
        ],
      });
      return;
    }
    if (markupTool === "text") {
      const label = textInput.trim() || tr(lang, "ملاحظة سريرية", "Clinical Note");
      commitState({
        ...state,
        annotations: [
          ...state.annotations,
          {
            id: `ann-${Date.now()}`,
            type: "text",
            x1: pt.x,
            y1: pt.y,
            text: label,
            fontSize,
            opacity: markupOpacity,
            color: markupColor,
          },
        ],
      });
      return;
    }
    if (markupTool === "angle") {
      const nextPts = [...anglePoints, pt];
      if (nextPts.length < 3) {
        setAnglePoints(nextPts);
        setDraftAnnotation(
          nextPts.length === 2
            ? {
                id: "draft-angle",
                type: "line",
                x1: nextPts[0].x,
                y1: nextPts[0].y,
                x2: nextPts[1].x,
                y2: nextPts[1].y,
                strokeWidth,
                color: markupColor,
              }
            : { id: "draft-angle-p1", type: "point", x1: nextPts[0].x, y1: nextPts[0].y, color: markupColor },
        );
      } else {
        setAnglePoints([]);
        setDraftAnnotation(null);
        commitState({
          ...state,
          annotations: [
            ...state.annotations,
            {
              id: `ann-${Date.now()}`,
              type: "angle",
              x1: nextPts[0].x,
              y1: nextPts[0].y,
              x2: nextPts[1].x,
              y2: nextPts[1].y,
              x3: nextPts[2].x,
              y3: nextPts[2].y,
              strokeWidth,
              opacity: markupOpacity,
              color: markupColor,
            },
          ],
        });
      }
      return;
    }

    e.currentTarget.setPointerCapture?.(e.pointerId);
    activeDraftRef.current = { mode: "markup", points: [pt], startX: pt.x, startY: pt.y };
    if (markupTool === "freehand" || markupTool === "highlighter") {
      setDraftAnnotation({
        id: "draft-freehand",
        type: markupTool,
        x1: pt.x,
        y1: pt.y,
        points: [pt],
        strokeWidth,
        opacity: markupTool === "highlighter" ? Math.min(markupOpacity, 0.45) : markupOpacity,
        color: markupColor,
      });
    } else {
      setDraftAnnotation({
        id: "draft-shape",
        type: markupTool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
        strokeWidth,
        opacity: markupOpacity,
        color: markupColor,
      });
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const draft = activeDraftRef.current;
    if (!draft) return;
    const pt = normalizedCoords(e);
    if (!pt) return;

    if (draft.mode === "retouch" && (retouchTool === "blur" || retouchTool === "mosaic")) {
      const last = draft.points[draft.points.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.008) {
        draft.points.push(pt);
        setDraftBlurStroke({
          id: `blur-draft`,
          mode: retouchTool,
          radius: brushRadius,
          strength: brushStrength,
          points: [...draft.points],
        });
      }
      return;
    }

    if (draft.mode === "markup") {
      if (markupTool === "freehand" || markupTool === "highlighter") {
        const last = draft.points[draft.points.length - 1];
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.005) {
          draft.points.push(pt);
          setDraftAnnotation({
            id: "draft-freehand",
            type: markupTool,
            x1: draft.startX,
            y1: draft.startY,
            points: [...draft.points],
            strokeWidth,
            opacity: markupTool === "highlighter" ? Math.min(markupOpacity, 0.45) : markupOpacity,
            color: markupColor,
          });
        }
      } else if (markupTool === "arrow" || markupTool === "line" || markupTool === "rect" || markupTool === "ellipse") {
        setDraftAnnotation({
          id: "draft-shape",
          type: markupTool,
          x1: draft.startX,
          y1: draft.startY,
          x2: pt.x,
          y2: pt.y,
          strokeWidth,
          opacity: markupOpacity,
          color: markupColor,
        });
      }
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const draft = activeDraftRef.current;
    if (!draft) return;
    activeDraftRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);

    const pt = normalizedCoords(e) ?? { x: draft.startX, y: draft.startY };

    if (draft.mode === "retouch" && (retouchTool === "blur" || retouchTool === "mosaic")) {
      const finished: BlurStroke = {
        id: `blur-${Date.now()}`,
        mode: retouchTool,
        radius: brushRadius,
        strength: brushStrength,
        points: draft.points.length > 0 ? draft.points : [pt],
      };
      setDraftBlurStroke(null);
      commitState({ ...state, blurStrokes: [...state.blurStrokes, finished] });
      return;
    }

    if (draft.mode === "markup") {
      setDraftAnnotation(null);
      if (markupTool === "freehand" || markupTool === "highlighter") {
        commitState({
          ...state,
          annotations: [
            ...state.annotations,
            {
              id: `ann-${Date.now()}`,
              type: markupTool,
              x1: draft.startX,
              y1: draft.startY,
              points: draft.points.length > 0 ? draft.points : [pt],
              strokeWidth,
              opacity: markupTool === "highlighter" ? Math.min(markupOpacity, 0.45) : markupOpacity,
              color: markupColor,
            },
          ],
        });
      } else if (markupTool === "arrow" || markupTool === "line" || markupTool === "rect" || markupTool === "ellipse") {
        commitState({
          ...state,
          annotations: [
            ...state.annotations,
            {
              id: `ann-${Date.now()}`,
              type: markupTool,
              x1: draft.startX,
              y1: draft.startY,
              x2: pt.x,
              y2: pt.y,
              strokeWidth,
              opacity: markupOpacity,
              color: markupColor,
            },
          ],
        });
      }
    }
  };

  const renderFullExport = useCallback(async (): Promise<{ dataUrl: string; blob: Blob; mimeType: string; filename: string }> => {
    const canvas = typeof document !== "undefined" ? document.createElement("canvas") : canvasRef.current;
    if (!canvas) throw new Error("Canvas unavailable");

    if (loadedImageRef.current) {
      renderPhotoToCanvas(canvas, loadedImageRef.current, state, {
        previewMaxDim: 2200,
        applyCrop: true,
        showOriginal: false,
      });
    } else if (canvasRef.current) {
      // Fallback to currently rendered preview canvas (e.g. headless test mock)
      const dataUrl = canvasRef.current.toDataURL(state.exportFormat, state.exportQuality);
      const ext = exportExtensionFor(state.exportFormat);
      const safeName = `${((state.anonymizeBar.enabled ? "eye-area-masked" : media.title) || "photo").replace(/[^\w\u0600-\u06FF-]+/g, "_")}-edited.${ext}`;
      return { dataUrl, blob: dataUrlToBlob(dataUrl), mimeType: state.exportFormat, filename: safeName };
    }

    const mimeType = state.exportFormat;
    const dataUrl = canvas.toDataURL(mimeType, mimeType === "image/png" ? undefined : state.exportQuality);
    const blob = await new Promise<Blob>((resolve) => {
      if (typeof canvas.toBlob === "function") {
        canvas.toBlob(
          (b) => resolve(b ?? dataUrlToBlob(dataUrl)),
          mimeType,
          mimeType === "image/png" ? undefined : state.exportQuality,
        );
      } else {
        resolve(dataUrlToBlob(dataUrl));
      }
    });
    const ext = exportExtensionFor(mimeType);
    const safeName = `${((state.anonymizeBar.enabled ? "eye-area-masked" : media.title) || "photo").replace(/[^\w\u0600-\u06FF-]+/g, "_")}-edited.${ext}`;
    return { dataUrl, blob, mimeType, filename: safeName };
  }, [media.title, state]);

  const handleDownloadLocal = async () => {
    setSaveError("");
    try {
      const exported = await renderFullExport();
      const url = URL.createObjectURL(exported.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = exported.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : tr(lang, "تعذر تنزيل الصورة.", "Failed to download photo."));
    }
  };

  const handleSaveDerivedCopy = async () => {
    setSaving(true);
    setSaveError("");
    try {
      const exported = await renderFullExport();
      const legacyState = toLegacyMediaEditorState(state);

      if (onCustomSave) {
        await onCustomSave({
          ...exported,
          eyeAreaMasked: state.anonymizeBar.enabled,
          state,
        });
        onClose();
        return;
      }

      const savedTitle = state.anonymizeBar.enabled
        ? tr(lang, "نسخة معدلة مع حجب العينين", "Edited with eyes covered")
        : media.title;
      const res = await api.saveDerivedImage(exported.dataUrl, savedTitle, {
        parentMediaId: media.id,
        adjustmentId: media.sessionId ?? null,
      });
      const derivedRecord: MediaRecord = {
        ...media,
        id: `doc-${res.documentId}`,
        title: state.anonymizeBar.enabled ? savedTitle : `${savedTitle} (${tr(lang, "نسخة معدلة", "Edited")})`,
        originalUrl: res.url,
        uploadDate: clinicTodayYmd(),
        isDerivedCopy: true,
        parentMediaId: media.id,
        sessionId: res.adjustmentId ? `adj-${res.adjustmentId}` : media.sessionId,
        editorState: legacyState,
      };
      onSaveDerived(derivedRecord, legacyState);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : tr(lang, "تعذر حفظ النسخة المعدلة.", "Failed to save derived copy."));
    } finally {
      setSaving(false);
    }
  };

  const handleExportCollage = async () => {
    const selected = allMedia.filter((m) => collageIds.includes(m.id)).slice(0, 4);
    if (selected.length === 0) return;
    setSaving(true);
    setSaveError("");
    try {
      const board = document.createElement("canvas");
      board.width = 1200;
      board.height = 900;
      const ctx = board.getContext("2d")!;
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, 1200, 900);

      const slots = [
        { x: 24, y: 24, w: 564, h: 414 },
        { x: 612, y: 24, w: 564, h: 414 },
        { x: 24, y: 462, w: 564, h: 414 },
        { x: 612, y: 462, w: 564, h: 414 },
      ];

      for (let i = 0; i < selected.length; i++) {
        const item = selected[i];
        const slot = slots[i];
        const im = new Image();
        im.crossOrigin = "anonymous";
        await new Promise<void>((resolve) => {
          im.onload = () => resolve();
          im.onerror = () => resolve();
          im.src = item.originalUrl;
        });
        const ratio = Math.min(slot.w / (im.naturalWidth || 1), slot.h / (im.naturalHeight || 1));
        const dw = (im.naturalWidth || 400) * ratio;
        const dh = (im.naturalHeight || 300) * ratio;
        ctx.drawImage(im, slot.x + (slot.w - dw) / 2, slot.y + (slot.h - dh) / 2, dw, dh);
        ctx.fillStyle = "rgba(15,23,42,0.75)";
        ctx.fillRect(slot.x, slot.y + slot.h - 28, slot.w, 28);
        ctx.fillStyle = "#e2e8f0";
        ctx.font = '14px "IBM Plex Sans Arabic", sans-serif';
        ctx.fillText(`${item.title} · ${item.stage} · ${item.captureDate}`, slot.x + 10, slot.y + slot.h - 9);
      }

      const dataUrl = board.toDataURL("image/jpeg", 0.92);
      const res = await api.saveDerivedImage(dataUrl, "clinical_board", {
        parentMediaId: media.id,
        adjustmentId: media.sessionId ?? null,
      });
      onSaveDerived({
        ...media,
        id: `doc-${res.documentId}`,
        title: tr(lang, "لوحة سريرية مجمعة (2×2)", "Clinical Composite Board (2×2)"),
        originalUrl: res.url,
        uploadDate: clinicTodayYmd(),
        isDerivedCopy: true,
        parentMediaId: media.id,
        sessionId: res.adjustmentId ? `adj-${res.adjustmentId}` : media.sessionId,
        editorState: { rotationDeg: 0, tiltDeg: 0, brightness: 100, contrast: 100, anonymizeBar: { enabled: false, yPct: 24, hPct: 10 }, annotations: [] },
      });
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : tr(lang, "تعذر حفظ اللوحة السريرية.", "Failed to save board."));
    } finally {
      setSaving(false);
    }
  };

  const tabs: Array<{ id: StudioTab; ar: string; en: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: "crop", ar: "القص والتدوير", en: "Crop", icon: Crop },
    { id: "adjust", ar: "الضبط", en: "Adjust", icon: SlidersHorizontal },
    { id: "filter", ar: "الفلاتر", en: "Filters", icon: Sparkles },
    { id: "markup", ar: "الرسم والتعليق", en: "Markup", icon: PenTool },
    { id: "retouch", ar: "المسح والتمويه", en: "Retouch", icon: Wand2 },
  ];

  const handleSelectAspect = (preset: AspectPreset, orientation?: AspectOrientation) => {
    const nextOrient = orientation ?? state.aspectOrientation;
    const nextCrop = computeAspectCropRect(preset, nextOrient, orientedDims.width, orientedDims.height, state.crop);
    commitState({
      ...state,
      aspectPreset: preset,
      aspectOrientation: nextOrient,
      crop: nextCrop,
      resizeWidth: null,
      resizeHeight: null,
    });
  };

  const canvasScaleCss = zoomMode === "fit" ? undefined : zoomMode;

  return (
    <div
      role="dialog"
      aria-label={tr(lang, "استوديو محرر الصور", "Photo Editor Studio")}
      className="fixed inset-0 z-50 bg-slate-950/90 flex items-center justify-center p-2 sm:p-4"
    >
      <div className="bg-slate-900 text-slate-100 border border-slate-700/80 rounded-2xl w-full max-w-[1400px] h-[94vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Top Windows 11 Photos Command Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-800 bg-slate-900/95">
          <div className="min-w-0 flex items-center gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold truncate">
                {tr(lang, "محرر الصور السريري المتكامل (يحفظ الأصل بدون تعديل)", "Windows-Grade Non-Destructive Photo Studio")}
              </h3>
              <p className="text-[11px] text-slate-400 truncate">
                {media.title} · {media.stage}
              </p>
            </div>
          </div>

          {/* 5 Windows Photos Center Tabs */}
          {!collageMode && (
            <div className="flex items-center gap-1 bg-slate-950/70 p-1 rounded-xl border border-slate-800 overflow-x-auto">
              {tabs.map((t) => {
                const Icon = t.icon;
                const active = activeTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(t.id);
                      setAnglePoints([]);
                      setDraftAnnotation(null);
                    }}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                      active ? "bg-teal-700 text-white shadow" : "text-slate-300 hover:bg-slate-800"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{lang === "ar" ? t.ar : t.en}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Right Action Controls */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {allowCollage && (
              <button
                type="button"
                onClick={() => setCollageMode((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border ${
                  collageMode ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>{tr(lang, "لوحة 2×2", "2×2 Board")}</span>
              </button>
            )}
            {!collageMode && (
              <>
                <button
                  type="button"
                  title={tr(lang, "تراجع (Ctrl+Z)", "Undo (Ctrl+Z)")}
                  onClick={handleUndo}
                  disabled={undoStack.length === 0}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded-lg border border-slate-700"
                >
                  <Undo2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{tr(lang, "تراجع", "Undo")}</span>
                </button>
                <button
                  type="button"
                  title={tr(lang, "إعادة (Ctrl+Y)", "Redo (Ctrl+Y)")}
                  onClick={handleRedo}
                  disabled={redoStack.length === 0}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded-lg border border-slate-700"
                >
                  <Redo2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{tr(lang, "إعادة", "Redo")}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setCompareMode((m) => (m === "off" ? "original" : m === "original" ? "split" : "off"))
                  }
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border ${
                    compareMode !== "off"
                      ? "bg-amber-600 border-amber-500 text-white"
                      : "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  }`}
                >
                  {compareMode === "split" ? <Contrast className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  <span>
                    {compareMode === "off"
                      ? tr(lang, "مقارنة بالأصل", "Compare")
                      : compareMode === "original"
                        ? tr(lang, "عرض الأصل", "Original")
                        : tr(lang, "مقارنة منقسمة", "Split View")}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => commitState(createDefaultPhotoEditorState())}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg text-slate-300"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{tr(lang, "إعادة تعيين الكل", "Reset All")}</span>
                </button>
              </>
            )}
            <button
              type="button"
              aria-label={tr(lang, "إغلاق", "Close")}
              onClick={onClose}
              className="p-1.5 hover:bg-slate-800 rounded-lg text-slate-400 hover:text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {collageMode ? (
          <div className="p-6 space-y-4 overflow-y-auto flex-1">
            <p className="text-sm text-slate-200">
              {tr(
                lang,
                "اختر حتى 4 صور سريرية لترتيبها في لوحة متناسقة الأبعاد وحفظها كنسخة مستقلة:",
                "Select up to 4 clinical images to compose an aspect-normalized clinical board:",
              )}
            </p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {allMedia
                .filter((m) => m.mediaKind === "photo" || m.mediaKind === "radiograph")
                .map((m) => {
                  const active = collageIds.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() =>
                        setCollageIds((prev) =>
                          prev.includes(m.id) ? prev.filter((x) => x !== m.id) : prev.length < 4 ? [...prev, m.id] : prev,
                        )
                      }
                      className={`p-2 rounded-lg border text-start transition-colors ${
                        active ? "border-teal-500 bg-teal-950/50" : "border-slate-700 bg-slate-800"
                      }`}
                    >
                      <img src={m.originalUrl} alt={m.title} className="w-full h-28 object-cover rounded mb-2" />
                      <p className="text-xs font-medium truncate">{m.title}</p>
                      <p className="text-[11px] text-slate-400 font-mono tabular-nums">
                        {m.stage} · {m.captureDate}
                      </p>
                    </button>
                  );
                })}
            </div>
            <button
              type="button"
              disabled={saving || collageIds.length === 0}
              onClick={handleExportCollage}
              className="inline-flex items-center gap-2 px-4 py-2 bg-teal-700 hover:bg-teal-600 text-white text-xs font-medium rounded-lg"
            >
              <Save className="w-4 h-4" />
              <span>{saving ? tr(lang, "جاري الحفظ...", "Saving...") : tr(lang, "إنشاء وحفظ اللوحة السريرية", "Generate & Save Composite Board")}</span>
            </button>
          </div>
        ) : (
          <>
            {/* Main Studio Grid: Canvas Viewport + Inspector Sidebar */}
            <div className="grid grid-cols-1 lg:grid-cols-12 flex-1 min-h-0 overflow-hidden">
              {/* Interactive Canvas Stage */}
              <div className="lg:col-span-8 xl:col-span-9 bg-slate-950 flex flex-col items-center justify-center p-4 overflow-auto relative">
                {imageError ? (
                  <div className="text-center text-sm text-red-300 bg-red-950/40 border border-red-800 rounded-xl p-4">
                    {tr(lang, "تعذر تحميل الصورة للتحرير.", "Failed to load image into editor.")}
                  </div>
                ) : (
                  <div
                    className="relative inline-flex items-center justify-center"
                    style={
                      canvasScaleCss
                        ? { transform: `scale(${canvasScaleCss})`, transformOrigin: "center center" }
                        : undefined
                    }
                  >
                    <canvas
                      ref={canvasRef}
                      onPointerDown={handleCanvasPointerDown}
                      onPointerMove={handleCanvasPointerMove}
                      onPointerUp={handleCanvasPointerUp}
                      className={`border border-slate-800 shadow-xl ${
                        canvasScaleCss ? "" : "max-w-full max-h-[68vh]"
                      } ${
                        activeTab === "markup" && markupTool !== "select"
                          ? "cursor-crosshair"
                          : activeTab === "retouch" && retouchTool !== "none"
                            ? "cursor-cell"
                            : "cursor-default"
                      }`}
                    />

                    {/* Split comparison overlay canvas */}
                    {compareMode === "split" && (
                      <div
                        className="absolute inset-0 overflow-hidden pointer-events-none"
                        style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                      >
                        <canvas
                          ref={originalCanvasRef}
                          className={canvasScaleCss ? "w-full h-full" : "max-w-full max-h-[68vh] w-full h-full"}
                        />
                        <div
                          className="absolute inset-y-0 w-0.5 bg-amber-400 shadow"
                          style={{ left: `${splitPct}%` }}
                        />
                      </div>
                    )}

                    {/* Interactive Crop Box with 8 drag handles on Crop tab */}
                    {activeTab === "crop" && compareMode === "off" && (
                      <CropOverlay
                        crop={state.crop}
                        aspectPreset={state.aspectPreset}
                        aspectOrientation={state.aspectOrientation}
                        orientedWidth={orientedDims.width}
                        orientedHeight={orientedDims.height}
                        onChange={(nextCrop) => previewState({ ...state, crop: nextCrop })}
                        onCommit={(finalCrop: CropRect) =>
                          commitState({ ...state, crop: finalCrop, resizeWidth: null, resizeHeight: null })
                        }
                      />
                    )}
                  </div>
                )}

                {compareMode === "split" && (
                  <div className="mt-3 w-64 flex items-center gap-2 text-[11px] text-amber-300 bg-slate-900/90 px-3 py-1.5 rounded-full border border-slate-700">
                    <span>{tr(lang, "الأصل", "Orig")}</span>
                    <input
                      type="range"
                      aria-label={tr(lang, "شريط المقارنة", "Split comparison")}
                      min={5}
                      max={95}
                      value={splitPct}
                      onChange={(e) => setSplitPct(Number(e.target.value))}
                      className="flex-1 accent-amber-400"
                    />
                    <span>{tr(lang, "المعدّل", "Edit")}</span>
                  </div>
                )}
              </div>

              {/* Right Tool Inspector + Save Footer */}
              <div className="lg:col-span-4 xl:col-span-3 border-s border-slate-800 flex flex-col min-h-0 bg-slate-900/95">
                <div className="p-4 overflow-y-auto flex-1 text-xs">
                  {activeTab === "crop" && (
                    <CropInspectorPanel
                      lang={lang}
                      state={state}
                      orientedWidth={orientedDims.width}
                      orientedHeight={orientedDims.height}
                      onRotate={(delta) =>
                        commitState({
                          ...state,
                          rotationDeg: (((state.rotationDeg + delta) % 360) + 360) % 360,
                          crop: { x: 0, y: 0, w: 1, h: 1 },
                          resizeWidth: null,
                          resizeHeight: null,
                        })
                      }
                      onFlip={(axis) =>
                        commitState({
                          ...state,
                          flipH: axis === "h" ? !state.flipH : state.flipH,
                          flipV: axis === "v" ? !state.flipV : state.flipV,
                        })
                      }
                      onSelectAspect={handleSelectAspect}
                      onStraightenChange={(deg, commit) => {
                        const next = { ...state, straightenDeg: deg };
                        if (commit) commitState(next);
                        else previewState(next);
                      }}
                      onResizeChange={(w, h, lock) =>
                        commitState({ ...state, resizeWidth: w, resizeHeight: h, lockAspect: lock })
                      }
                      onResetCrop={() =>
                        commitState({
                          ...state,
                          crop: { x: 0, y: 0, w: 1, h: 1 },
                          aspectPreset: "free",
                          rotationDeg: 0,
                          straightenDeg: 0,
                          flipH: false,
                          flipV: false,
                          resizeWidth: null,
                          resizeHeight: null,
                        })
                      }
                    />
                  )}

                  {activeTab === "adjust" && (
                    <AdjustInspectorPanel
                      lang={lang}
                      adjustments={state.adjustments}
                      onChange={(adj, commit) => {
                        const next = { ...state, adjustments: adj };
                        if (commit) commitState(next);
                        else previewState(next);
                      }}
                      onAutoEnhance={handleAutoEnhance}
                      onResetAdjustments={() =>
                        commitState({ ...state, adjustments: { ...createDefaultPhotoEditorState().adjustments } })
                      }
                    />
                  )}

                  {activeTab === "filter" && (
                    <FilterInspectorPanel
                      lang={lang}
                      filterPreset={state.filterPreset}
                      filterIntensity={state.filterIntensity}
                      thumbnails={filterThumbs}
                      onSelectFilter={(presetId: PhotoFilterPresetId) =>
                        commitState({ ...state, filterPreset: presetId })
                      }
                      onIntensityChange={(intensity, commit) => {
                        const next = { ...state, filterIntensity: intensity };
                        if (commit) commitState(next);
                        else previewState(next);
                      }}
                    />
                  )}

                  {activeTab === "markup" && (
                    <MarkupInspectorPanel
                      lang={lang}
                      tool={markupTool}
                      color={markupColor}
                      strokeWidth={strokeWidth}
                      opacity={markupOpacity}
                      fontSize={fontSize}
                      textInput={textInput}
                      annotationCount={state.annotations.length}
                      onToolChange={(t) => {
                        setMarkupTool(t);
                        setAnglePoints([]);
                        setDraftAnnotation(null);
                      }}
                      onColorChange={setMarkupColor}
                      onStrokeWidthChange={setStrokeWidth}
                      onOpacityChange={setMarkupOpacity}
                      onFontSizeChange={setFontSize}
                      onTextInputChange={setTextInput}
                      onClearAnnotations={() => commitState({ ...state, annotations: [] })}
                    />
                  )}

                  {activeTab === "retouch" && (
                    <RetouchInspectorPanel
                      lang={lang}
                      state={state}
                      retouchTool={retouchTool}
                      brushRadius={brushRadius}
                      brushStrength={brushStrength}
                      onRetouchToolChange={setRetouchTool}
                      onBrushRadiusChange={setBrushRadius}
                      onBrushStrengthChange={setBrushStrength}
                      onClearRetouch={() => commitState({ ...state, retouchSpots: [], blurStrokes: [] })}
                      onBackgroundBlurChange={(bg, commit) => {
                        const next = { ...state, backgroundBlur: bg };
                        if (commit) commitState(next);
                        else previewState(next);
                      }}
                      onAnonymizeChange={(bar, commit) => {
                        const next = { ...state, anonymizeBar: bar };
                        if (commit) commitState(next);
                        else previewState(next);
                      }}
                    />
                  )}
                </div>

                {/* Export & Save Controls */}
                <div className="p-3.5 border-t border-slate-800 bg-slate-900 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-[11px] text-slate-400">
                      {tr(lang, "صيغة التصدير", "Format")}
                    </label>
                    <select
                      aria-label={tr(lang, "صيغة التصدير", "Export Format")}
                      value={state.exportFormat}
                      onChange={(e) => commitState({ ...state, exportFormat: e.target.value as ExportFormat })}
                      className="px-2 py-1 bg-slate-800 border border-slate-700 rounded text-[11px] font-mono"
                    >
                      <option value="image/jpeg">JPEG</option>
                      <option value="image/png">PNG</option>
                      <option value="image/webp">WebP</option>
                    </select>
                  </div>
                  {state.exportFormat !== "image/png" && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">
                        {tr(lang, "الجودة", "Quality")} ({Math.round(state.exportQuality * 100)}%)
                      </span>
                      <input
                        type="range"
                        aria-label={tr(lang, "جودة التصدير", "Export Quality")}
                        min={60}
                        max={100}
                        value={Math.round(state.exportQuality * 100)}
                        onChange={(e) => setState({ ...state, exportQuality: Number(e.target.value) / 100 })}
                        className="w-28 accent-teal-500"
                      />
                    </div>
                  )}

                  {saveError && (
                    <div className="p-2 rounded bg-red-950/80 border border-red-700 text-red-200 text-[11px]">
                      {saveError}
                    </div>
                  )}
                  <p className="text-[10px] text-slate-400 leading-relaxed">
                    {tr(
                      lang,
                      "سلامة السجل الطبي: الصورة الأصلية تبقى محفوظة دون أي تعديل، ويتم حفظ التغييرات كنسخة مشتقة منفصلة.",
                      "Clinical integrity: Original image remains untouched; edits save as a separate derived copy.",
                    )}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleDownloadLocal()}
                      className="px-3 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-lg inline-flex items-center gap-1.5 font-medium"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{tr(lang, "تنزيل", "Download")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSaveDerivedCopy()}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 px-3 bg-teal-700 hover:bg-teal-600 disabled:opacity-50 text-white font-medium rounded-lg"
                    >
                      <Save className="w-4 h-4" />
                      <span>{saving ? tr(lang, "جاري الحفظ...", "Saving...") : tr(lang, "حفظ كنسخة مشتقة", "Save Derived Copy")}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Bottom Windows Photos Zoom & Metadata Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 border-t border-slate-800 bg-slate-900/95 text-[11px] text-slate-400">
              <div className="flex items-center gap-3 font-mono tabular-nums" dir="ltr">
                <span>
                  {outputDims.fullCroppedWidth} × {outputDims.fullCroppedHeight} px
                </span>
                <span>·</span>
                <span>
                  {state.rotationDeg}° / {state.straightenDeg}°
                </span>
              </div>
              <div className="flex items-center gap-2" dir="ltr">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() =>
                    setZoomMode((z) => clamp((typeof z === "number" ? z : 1) - 0.15, 0.25, 4))
                  }
                  className="p-1 hover:bg-slate-800 rounded text-slate-300"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <input
                  type="range"
                  aria-label="Zoom percentage"
                  min={25}
                  max={400}
                  step={5}
                  value={Math.round((typeof zoomMode === "number" ? zoomMode : 1) * 100)}
                  onChange={(e) => setZoomMode(Number(e.target.value) / 100)}
                  className="w-28 accent-teal-500"
                />
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() =>
                    setZoomMode((z) => clamp((typeof z === "number" ? z : 1) + 0.15, 0.25, 4))
                  }
                  className="p-1 hover:bg-slate-800 rounded text-slate-300"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                <span className="font-mono tabular-nums w-12 text-center text-slate-200">
                  {zoomMode === "fit" ? tr(lang, "ملاءمة", "Fit") : `${Math.round(zoomMode * 100)}%`}
                </span>
                <button
                  type="button"
                  onClick={() => setZoomMode("fit")}
                  className={`px-2 py-0.5 rounded border text-[10px] ${
                    zoomMode === "fit" ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700"
                  }`}
                >
                  Fit
                </button>
                <button
                  type="button"
                  onClick={() => setZoomMode(1)}
                  className={`px-2 py-0.5 rounded border text-[10px] ${
                    zoomMode === 1 ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700"
                  }`}
                >
                  100%
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export const PhotoEditorModal: React.FC<PhotoEditorModalProps> = ({
  open,
  media,
  allMedia,
  lang,
  onClose,
  onSaveDerived,
  onCustomSave,
  allowCollage = true,
}) => {
  if (!open || !media) return null;
  return (
    <PhotoEditorWorkspace
      key={`${media.id}-${media.originalUrl}`}
      media={media}
      allMedia={allMedia}
      lang={lang}
      onClose={onClose}
      onSaveDerived={onSaveDerived}
      onCustomSave={onCustomSave}
      allowCollage={allowCollage}
    />
  );
};
