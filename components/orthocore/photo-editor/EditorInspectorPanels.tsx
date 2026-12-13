"use client";

import React from "react";
import {
  ArrowUpRight,
  Circle,
  CircleDot,
  Compass,
  Eraser,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Highlighter,
  Lock,
  Minus,
  MousePointer2,
  Paintbrush,
  PenTool,
  RotateCcw,
  RotateCw,
  Sparkles,
  Square,
  Type as TypeIcon,
  Unlock,
  Wand2,
} from "lucide-react";
import type { Language } from "@/lib/orthocore/types";
import { tr } from "@/lib/orthocore/translations";
import {
  ASPECT_PRESET_LABELS,
  DEFAULT_ADJUSTMENTS,
  PHOTO_FILTER_PRESETS,
  type AspectOrientation,
  type AspectPreset,
  type PhotoAdjustments,
  type PhotoEditorState,
  type PhotoFilterPresetId,
} from "@/lib/photo-editor-engine";

export type StudioTab = "crop" | "adjust" | "filter" | "markup" | "retouch";
export type MarkupTool =
  | "select"
  | "freehand"
  | "highlighter"
  | "eraser"
  | "arrow"
  | "line"
  | "rect"
  | "ellipse"
  | "point"
  | "angle"
  | "text";
export type RetouchTool = "none" | "spot" | "blur" | "mosaic";

export const MARKUP_SWATCHES = [
  "#f43f5e",
  "#f59e0b",
  "#10b981",
  "#38bdf8",
  "#2dd4bf",
  "#a855f7",
  "#ffffff",
  "#0f172a",
] as const;

interface SliderRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  defaultValue?: number;
  onChange: (next: number) => void;
  onCommit?: () => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  label,
  value,
  min,
  max,
  step = 1,
  unit = "",
  defaultValue = 0,
  onChange,
  onCommit,
}) => (
  <div className="space-y-1">
    <div className="flex items-center justify-between text-[11px]">
      <span className="text-slate-300">{label}</span>
      <button
        type="button"
        title={label}
        onDoubleClick={() => {
          onChange(defaultValue);
          onCommit?.();
        }}
        className="font-mono tabular-nums text-teal-300 hover:text-teal-200"
      >
        {value > 0 && min < 0 ? `+${value}` : value}
        {unit}
      </button>
    </div>
    <input
      type="range"
      aria-label={label}
      min={min}
      max={max}
      step={step}
      value={value}
      onDoubleClick={() => {
        onChange(defaultValue);
        onCommit?.();
      }}
      onChange={(e) => onChange(Number(e.target.value))}
      onMouseUp={() => onCommit?.()}
      onTouchEnd={() => onCommit?.()}
      className="w-full accent-teal-500 h-1.5 cursor-pointer"
    />
  </div>
);

interface CropPanelProps {
  lang: Language;
  state: PhotoEditorState;
  orientedWidth: number;
  orientedHeight: number;
  onRotate: (delta: -90 | 90) => void;
  onFlip: (axis: "h" | "v") => void;
  onSelectAspect: (preset: AspectPreset, orientation?: AspectOrientation) => void;
  onStraightenChange: (deg: number, commit?: boolean) => void;
  onResizeChange: (w: number | null, h: number | null, lock: boolean) => void;
  onResetCrop: () => void;
}

export const CropInspectorPanel: React.FC<CropPanelProps> = ({
  lang,
  state,
  orientedWidth,
  orientedHeight,
  onRotate,
  onFlip,
  onSelectAspect,
  onStraightenChange,
  onResizeChange,
  onResetCrop,
}) => {
  const defaultW = Math.max(1, Math.round(orientedWidth * state.crop.w));
  const defaultH = Math.max(1, Math.round(orientedHeight * state.crop.h));

  return (
    <div className="space-y-4">
      <div>
        <p className="text-[11px] font-semibold text-slate-300 mb-2">
          {tr(lang, "التدوير والانعكاس", "Rotate & Flip")}
        </p>
        <div className="grid grid-cols-4 gap-1.5">
          <button
            type="button"
            onClick={() => onRotate(-90)}
            className="flex flex-col items-center gap-1 py-2 px-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg text-[10px]"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>-90°</span>
          </button>
          <button
            type="button"
            onClick={() => onRotate(90)}
            className="flex flex-col items-center gap-1 py-2 px-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg text-[10px]"
          >
            <RotateCw className="w-3.5 h-3.5" />
            <span>+90°</span>
          </button>
          <button
            type="button"
            onClick={() => onFlip("h")}
            className={`flex flex-col items-center gap-1 py-2 px-1 border rounded-lg text-[10px] ${
              state.flipH ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 hover:bg-slate-700 border-slate-700"
            }`}
          >
            <FlipHorizontal2 className="w-3.5 h-3.5" />
            <span>{tr(lang, "قلب أفقي", "Flip H")}</span>
          </button>
          <button
            type="button"
            onClick={() => onFlip("v")}
            className={`flex flex-col items-center gap-1 py-2 px-1 border rounded-lg text-[10px] ${
              state.flipV ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 hover:bg-slate-700 border-slate-700"
            }`}
          >
            <FlipVertical2 className="w-3.5 h-3.5" />
            <span>{tr(lang, "قلب عمودي", "Flip V")}</span>
          </button>
        </div>
      </div>

      <div className="pt-3 border-t border-slate-800">
        <SliderRow
          label={tr(lang, "استقامة وميل دقيق", "Straighten")}
          value={state.straightenDeg}
          min={-45}
          max={45}
          step={0.5}
          unit="°"
          defaultValue={0}
          onChange={(v) => onStraightenChange(v, false)}
          onCommit={() => onStraightenChange(state.straightenDeg, true)}
        />
      </div>

      <div className="pt-3 border-t border-slate-800 space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-[11px] font-semibold text-slate-300">
            {tr(lang, "نسبة القص (Aspect Ratio)", "Aspect Ratio")}
          </p>
          <div className="inline-flex rounded-md border border-slate-700 overflow-hidden text-[10px]">
            {(["landscape", "portrait"] as const).map((orient) => (
              <button
                key={orient}
                type="button"
                onClick={() => onSelectAspect(state.aspectPreset, orient)}
                className={`px-2 py-0.5 ${
                  state.aspectOrientation === orient ? "bg-teal-700 text-white" : "bg-slate-800 text-slate-300"
                }`}
              >
                {orient === "landscape" ? tr(lang, "أفقي", "Land") : tr(lang, "عمودي", "Port")}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {ASPECT_PRESET_LABELS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectAspect(preset.id)}
              className={`py-1.5 px-2 rounded-lg border text-[11px] font-mono ${
                state.aspectPreset === preset.id
                  ? "bg-teal-700 border-teal-500 text-white"
                  : "bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300"
              }`}
            >
              {lang === "ar" ? preset.ar : preset.en}
            </button>
          ))}
        </div>
      </div>

      <div className="pt-3 border-t border-slate-800 space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-[11px] font-semibold text-slate-300">
            {tr(lang, "تغيير الأبعاد (Resize px)", "Resize Dimensions (px)")}
          </p>
          <button
            type="button"
            onClick={() => onResizeChange(state.resizeWidth, state.resizeHeight, !state.lockAspect)}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] ${
              state.lockAspect ? "bg-slate-800 border-teal-600 text-teal-300" : "bg-slate-800 border-slate-700 text-slate-400"
            }`}
          >
            {state.lockAspect ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
            <span>{tr(lang, "تثبيت النسبة", "Lock Ratio")}</span>
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2" dir="ltr">
          <label className="space-y-1 text-[10px] text-slate-400">
            <span>W (px)</span>
            <input
              type="number"
              min={32}
              max={6000}
              value={state.resizeWidth ?? defaultW}
              onChange={(e) => {
                const w = Number(e.target.value) || defaultW;
                const h = state.lockAspect ? Math.max(16, Math.round((w * defaultH) / defaultW)) : state.resizeHeight;
                onResizeChange(w, h ?? null, state.lockAspect);
              }}
              className="w-full px-2 py-1 bg-slate-800 border border-slate-700 rounded text-xs text-slate-100 font-mono"
            />
          </label>
          <label className="space-y-1 text-[10px] text-slate-400">
            <span>H (px)</span>
            <input
              type="number"
              min={32}
              max={6000}
              value={state.resizeHeight ?? defaultH}
              onChange={(e) => {
                const h = Number(e.target.value) || defaultH;
                const w = state.lockAspect ? Math.max(16, Math.round((h * defaultW) / defaultH)) : state.resizeWidth;
                onResizeChange(w ?? null, h, state.lockAspect);
              }}
              className="w-full px-2 py-1 bg-slate-800 border border-slate-700 rounded text-xs text-slate-100 font-mono"
            />
          </label>
        </div>
        <button
          type="button"
          onClick={onResetCrop}
          className="text-[11px] text-amber-400 hover:underline"
        >
          {tr(lang, "إعادة تعيين القص والأبعاد", "Reset Crop & Dimensions")}
        </button>
      </div>
    </div>
  );
};

interface AdjustPanelProps {
  lang: Language;
  adjustments: PhotoAdjustments;
  onChange: (next: PhotoAdjustments, commit?: boolean) => void;
  onAutoEnhance: () => void;
  onResetAdjustments: () => void;
}

export const AdjustInspectorPanel: React.FC<AdjustPanelProps> = ({
  lang,
  adjustments,
  onChange,
  onAutoEnhance,
  onResetAdjustments,
}) => {
  const updateKey = (key: keyof PhotoAdjustments, val: number, commit = false) => {
    onChange({ ...adjustments, [key]: val }, commit);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onAutoEnhance}
          className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 px-3 bg-gradient-to-r from-teal-700 to-sky-700 hover:from-teal-600 hover:to-sky-600 text-white rounded-lg font-medium text-xs shadow"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{tr(lang, "تحسين تلقائي", "Auto Enhance")}</span>
        </button>
        <button
          type="button"
          onClick={() => onResetAdjustments()}
          disabled={Object.entries(adjustments).every(([k, v]) => v === DEFAULT_ADJUSTMENTS[k as keyof PhotoAdjustments])}
          className="px-2.5 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 rounded-lg text-[11px]"
        >
          {tr(lang, "تصفير", "Reset")}
        </button>
      </div>

      <div className="space-y-2.5 pt-2 border-t border-slate-800">
        <p className="text-[11px] font-semibold text-slate-300">{tr(lang, "الضوء", "Light")}</p>
        <SliderRow
          label={tr(lang, "الإضاءة", "Brightness")}
          value={adjustments.brightness}
          min={-100}
          max={100}
          onChange={(v) => updateKey("brightness", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "التعرّض", "Exposure")}
          value={adjustments.exposure}
          min={-100}
          max={100}
          onChange={(v) => updateKey("exposure", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "التباين", "Contrast")}
          value={adjustments.contrast}
          min={-100}
          max={100}
          onChange={(v) => updateKey("contrast", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "الإبرازات", "Highlights")}
          value={adjustments.highlights}
          min={-100}
          max={100}
          onChange={(v) => updateKey("highlights", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "الظلال", "Shadows")}
          value={adjustments.shadows}
          min={-100}
          max={100}
          onChange={(v) => updateKey("shadows", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "تظليل الحواف (Vignette)", "Vignette")}
          value={adjustments.vignette}
          min={0}
          max={100}
          onChange={(v) => updateKey("vignette", v)}
          onCommit={() => onChange(adjustments, true)}
        />
      </div>

      <div className="space-y-2.5 pt-3 border-t border-slate-800">
        <p className="text-[11px] font-semibold text-slate-300">{tr(lang, "اللون والوضوح", "Color & Clarity")}</p>
        <SliderRow
          label={tr(lang, "التشبّع اللوني", "Saturation")}
          value={adjustments.saturation}
          min={-100}
          max={100}
          onChange={(v) => updateKey("saturation", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "الدفء الحراري", "Warmth")}
          value={adjustments.warmth}
          min={-100}
          max={100}
          onChange={(v) => updateKey("warmth", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "الصبغة (Tint)", "Tint")}
          value={adjustments.tint}
          min={-100}
          max={100}
          onChange={(v) => updateKey("tint", v)}
          onCommit={() => onChange(adjustments, true)}
        />
        <SliderRow
          label={tr(lang, "الوضوح والحدّة (Clarity)", "Clarity")}
          value={adjustments.clarity}
          min={0}
          max={100}
          onChange={(v) => updateKey("clarity", v)}
          onCommit={() => onChange(adjustments, true)}
        />
      </div>
    </div>
  );
};

interface FilterPanelProps {
  lang: Language;
  filterPreset: PhotoFilterPresetId;
  filterIntensity: number;
  thumbnails: Record<string, string>;
  onSelectFilter: (id: PhotoFilterPresetId) => void;
  onIntensityChange: (intensity: number, commit?: boolean) => void;
}

export const FilterInspectorPanel: React.FC<FilterPanelProps> = ({
  lang,
  filterPreset,
  filterIntensity,
  thumbnails,
  onSelectFilter,
  onIntensityChange,
}) => (
  <div className="space-y-4">
    <SliderRow
      label={tr(lang, "شدة الفلتر", "Filter Intensity")}
      value={filterIntensity}
      min={0}
      max={100}
      unit="%"
      defaultValue={100}
      onChange={(v) => onIntensityChange(v, false)}
      onCommit={() => onIntensityChange(filterIntensity, true)}
    />
    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-800">
      {PHOTO_FILTER_PRESETS.map((preset) => {
        const active = filterPreset === preset.id;
        const thumb = thumbnails[preset.id];
        return (
          <button
            key={preset.id}
            type="button"
            onClick={() => onSelectFilter(preset.id)}
            className={`p-1.5 rounded-lg border text-start transition-colors ${
              active ? "border-teal-500 bg-teal-950/60" : "border-slate-700 bg-slate-800/80 hover:border-slate-600"
            }`}
          >
            <div className="h-14 w-full rounded bg-slate-900 overflow-hidden mb-1 flex items-center justify-center">
              {thumb ? (
                <img src={thumb} alt={preset.nameEn} className="w-full h-full object-cover" />
              ) : (
                <span className="text-[10px] text-slate-500 font-mono">{preset.nameEn}</span>
              )}
            </div>
            <p className="text-[11px] font-medium truncate text-slate-200">
              {lang === "ar" ? preset.nameAr : preset.nameEn}
            </p>
          </button>
        );
      })}
    </div>
  </div>
);

interface MarkupPanelProps {
  lang: Language;
  tool: MarkupTool;
  color: string;
  strokeWidth: number;
  opacity: number;
  fontSize: number;
  textInput: string;
  annotationCount: number;
  onToolChange: (t: MarkupTool) => void;
  onColorChange: (c: string) => void;
  onStrokeWidthChange: (w: number) => void;
  onOpacityChange: (o: number) => void;
  onFontSizeChange: (s: number) => void;
  onTextInputChange: (t: string) => void;
  onClearAnnotations: () => void;
}

export const MarkupInspectorPanel: React.FC<MarkupPanelProps> = ({
  lang,
  tool,
  color,
  strokeWidth,
  opacity,
  fontSize,
  textInput,
  annotationCount,
  onToolChange,
  onColorChange,
  onStrokeWidthChange,
  onOpacityChange,
  onFontSizeChange,
  onTextInputChange,
  onClearAnnotations,
}) => {
  const tools: Array<{ id: MarkupTool; ar: string; en: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: "select", ar: "تحديد", en: "Select", icon: MousePointer2 },
    { id: "freehand", ar: "قلم حر", en: "Pen", icon: PenTool },
    { id: "highlighter", ar: "تحديد شفاف", en: "Highlighter", icon: Highlighter },
    { id: "eraser", ar: "ممحاة", en: "Eraser", icon: Eraser },
    { id: "arrow", ar: "سهم", en: "Arrow", icon: ArrowUpRight },
    { id: "line", ar: "خط", en: "Line", icon: Minus },
    { id: "rect", ar: "مستطيل", en: "Rectangle", icon: Square },
    { id: "ellipse", ar: "دائرة", en: "Ellipse", icon: Circle },
    { id: "point", ar: "نقطة", en: "Point", icon: CircleDot },
    { id: "angle", ar: "زاوية", en: "Angle", icon: Compass },
    { id: "text", ar: "نص", en: "Text", icon: TypeIcon },
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-1.5">
        {tools.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onToolChange(item.id)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                tool === item.id ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{lang === "ar" ? item.ar : item.en}</span>
            </button>
          );
        })}
      </div>

      {tool === "text" && (
        <div className="space-y-2 pt-2 border-t border-slate-800">
          <input
            type="text"
            value={textInput}
            onChange={(e) => onTextInputChange(e.target.value)}
            placeholder={tr(lang, "اكتب نص التعليق ثم انقر على الصورة...", "Annotation label, then click image...")}
            className="w-full px-2.5 py-1.5 bg-slate-800 border border-slate-700 rounded text-xs"
          />
          <SliderRow
            label={tr(lang, "حجم الخط", "Font Size")}
            value={fontSize}
            min={12}
            max={48}
            unit="px"
            defaultValue={18}
            onChange={onFontSizeChange}
          />
        </div>
      )}

      {tool === "angle" && (
        <p className="text-[11px] text-teal-300 bg-teal-950/50 border border-teal-800/70 rounded-lg p-2">
          {tr(lang, "انقر 3 نقاط على الصورة لقياس الزاوية بالدرجات.", "Click 3 points on the image to measure angle in degrees.")}
        </p>
      )}

      <div className="space-y-2 pt-3 border-t border-slate-800">
        <p className="text-[11px] font-semibold text-slate-300">{tr(lang, "لون القلم", "Brush Color")}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          {MARKUP_SWATCHES.map((swatch) => (
            <button
              key={swatch}
              type="button"
              aria-label={`Color ${swatch}`}
              onClick={() => onColorChange(swatch)}
              style={{ backgroundColor: swatch }}
              className={`w-6 h-6 rounded-full border-2 ${
                color.toLowerCase() === swatch ? "border-teal-400 scale-110" : "border-slate-600"
              }`}
            />
          ))}
          <input
            type="color"
            aria-label={tr(lang, "لون مخصص", "Custom Color")}
            value={color}
            onChange={(e) => onColorChange(e.target.value)}
            className="w-7 h-7 bg-transparent border border-slate-600 rounded cursor-pointer"
          />
        </div>
      </div>

      <div className="space-y-2.5 pt-2 border-t border-slate-800">
        <SliderRow
          label={tr(lang, "سمك الخط", "Stroke Width")}
          value={strokeWidth}
          min={1}
          max={28}
          unit="px"
          defaultValue={3}
          onChange={onStrokeWidthChange}
        />
        <SliderRow
          label={tr(lang, "الشفافية", "Opacity")}
          value={Math.round(opacity * 100)}
          min={15}
          max={100}
          unit="%"
          defaultValue={100}
          onChange={(v) => onOpacityChange(v / 100)}
        />
      </div>

      {annotationCount > 0 && (
        <button type="button" onClick={onClearAnnotations} className="text-[11px] text-amber-400 hover:underline">
          {tr(lang, `مسح جميع التعليقات (${annotationCount})`, `Clear Annotations (${annotationCount})`)}
        </button>
      )}
    </div>
  );
};

interface RetouchPanelProps {
  lang: Language;
  state: PhotoEditorState;
  retouchTool: RetouchTool;
  brushRadius: number;
  brushStrength: number;
  onRetouchToolChange: (t: RetouchTool) => void;
  onBrushRadiusChange: (r: number) => void;
  onBrushStrengthChange: (s: number) => void;
  onClearRetouch: () => void;
  onBackgroundBlurChange: (next: PhotoEditorState["backgroundBlur"], commit?: boolean) => void;
  onAnonymizeChange: (next: PhotoEditorState["anonymizeBar"], commit?: boolean) => void;
}

export const RetouchInspectorPanel: React.FC<RetouchPanelProps> = ({
  lang,
  state,
  retouchTool,
  brushRadius,
  brushStrength,
  onRetouchToolChange,
  onBrushRadiusChange,
  onBrushStrengthChange,
  onClearRetouch,
  onBackgroundBlurChange,
  onAnonymizeChange,
}) => (
  <div className="space-y-4">
    <div>
      <p className="text-[11px] font-semibold text-slate-300 mb-2">
        {tr(lang, "إزالة البقع وطمس الخصوصية", "Spot Fix & Privacy Brushes")}
      </p>
      <div className="grid grid-cols-3 gap-1.5">
        <button
          type="button"
          onClick={() => onRetouchToolChange(retouchTool === "spot" ? "none" : "spot")}
          className={`flex flex-col items-center gap-1 py-2 px-1 rounded-lg border text-[10px] ${
            retouchTool === "spot" ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700 text-slate-300"
          }`}
        >
          <Wand2 className="w-3.5 h-3.5" />
          <span>{tr(lang, "إزالة بقعة", "Spot Fix")}</span>
        </button>
        <button
          type="button"
          onClick={() => onRetouchToolChange(retouchTool === "blur" ? "none" : "blur")}
          className={`flex flex-col items-center gap-1 py-2 px-1 rounded-lg border text-[10px] ${
            retouchTool === "blur" ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700 text-slate-300"
          }`}
        >
          <Paintbrush className="w-3.5 h-3.5" />
          <span>{tr(lang, "تمويه", "Blur")}</span>
        </button>
        <button
          type="button"
          onClick={() => onRetouchToolChange(retouchTool === "mosaic" ? "none" : "mosaic")}
          className={`flex flex-col items-center gap-1 py-2 px-1 rounded-lg border text-[10px] ${
            retouchTool === "mosaic" ? "bg-teal-700 border-teal-500 text-white" : "bg-slate-800 border-slate-700 text-slate-300"
          }`}
        >
          <Paintbrush className="w-3.5 h-3.5" />
          <span>{tr(lang, "بكسلة", "Mosaic")}</span>
        </button>
      </div>
      <div className="mt-2.5 space-y-2">
        <SliderRow
          label={tr(lang, "حجم الفرشاة", "Brush Size")}
          value={Math.round(brushRadius * 1000)}
          min={8}
          max={100}
          defaultValue={30}
          onChange={(v) => onBrushRadiusChange(v / 1000)}
        />
        {(retouchTool === "blur" || retouchTool === "mosaic") && (
          <SliderRow
            label={tr(lang, "قوة التمويه", "Brush Strength")}
            value={Math.round(brushStrength * 100)}
            min={30}
            max={100}
            unit="%"
            defaultValue={85}
            onChange={(v) => onBrushStrengthChange(v / 100)}
          />
        )}
      </div>
      {(state.retouchSpots.length > 0 || state.blurStrokes.length > 0) && (
        <button type="button" onClick={onClearRetouch} className="mt-2 text-[11px] text-amber-400 hover:underline">
          {tr(
            lang,
            `مسح لمسات التنقيح (${state.retouchSpots.length + state.blurStrokes.length})`,
            `Clear Retouch Strokes (${state.retouchSpots.length + state.blurStrokes.length})`,
          )}
        </button>
      )}
    </div>

    <div className="pt-3 border-t border-slate-800 space-y-2.5">
      <button
        type="button"
        onClick={() => onBackgroundBlurChange({ ...state.backgroundBlur, enabled: !state.backgroundBlur.enabled }, true)}
        className={`w-full py-2 px-3 rounded-lg border text-xs font-medium ${
          state.backgroundBlur.enabled
            ? "bg-sky-700 border-sky-500 text-white"
            : "bg-slate-800 border-slate-700 text-slate-200"
        }`}
      >
        {tr(lang, "تمويه الخلفية التركيزي (Background Blur)", "Background Blur")}
      </button>
      {state.backgroundBlur.enabled && (
        <div className="space-y-2">
          <SliderRow
            label={tr(lang, "شدة التمويه", "Intensity")}
            value={state.backgroundBlur.intensity}
            min={10}
            max={100}
            unit="%"
            defaultValue={55}
            onChange={(v) => onBackgroundBlurChange({ ...state.backgroundBlur, intensity: v })}
            onCommit={() => onBackgroundBlurChange(state.backgroundBlur, true)}
          />
          <SliderRow
            label={tr(lang, "نطاق التركيز %", "Focus Area %")}
            value={Math.round(state.backgroundBlur.focusRx * 100)}
            min={12}
            max={55}
            unit="%"
            defaultValue={28}
            onChange={(v) =>
              onBackgroundBlurChange({ ...state.backgroundBlur, focusRx: v / 100, focusRy: (v / 100) * 1.15 })
            }
            onCommit={() => onBackgroundBlurChange(state.backgroundBlur, true)}
          />
        </div>
      )}
    </div>

    <div className="pt-3 border-t border-slate-800 space-y-2">
      <button
        type="button"
        onClick={() => onAnonymizeChange({ ...state.anonymizeBar, enabled: !state.anonymizeBar.enabled }, true)}
        className={`w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg border font-medium text-xs ${
          state.anonymizeBar.enabled
            ? "bg-amber-600 border-amber-500 text-white"
            : "bg-slate-800 border-slate-700 text-slate-200"
        }`}
      >
        <EyeOff className="w-3.5 h-3.5" />
        <span>{tr(lang, "شريط حجب منطقة العينين", "Cover the eye area")}</span>
      </button>
      {state.anonymizeBar.enabled && (
        <div className="space-y-2">
          <p className="text-xs text-amber-200">
            {tr(lang, "حجب العينين لا يجعل الصورة مجهولة الهوية. تحقق من كامل الصورة قبل مشاركتها.",
              "Covering eyes does not de-identify a photo. Check the whole image before sharing.")}
          </p>
          <SliderRow
            label={tr(lang, "موضع الشريط %", "Mask Y %")}
            value={state.anonymizeBar.yPct}
            min={5}
            max={80}
            unit="%"
            defaultValue={24}
            onChange={(v) => onAnonymizeChange({ ...state.anonymizeBar, yPct: v })}
            onCommit={() => onAnonymizeChange(state.anonymizeBar, true)}
          />
          <SliderRow
            label={tr(lang, "ارتفاع الشريط %", "Mask Height %")}
            value={state.anonymizeBar.hPct}
            min={4}
            max={35}
            unit="%"
            defaultValue={10}
            onChange={(v) => onAnonymizeChange({ ...state.anonymizeBar, hPct: v })}
            onCommit={() => onAnonymizeChange(state.anonymizeBar, true)}
          />
        </div>
      )}
    </div>
  </div>
);
