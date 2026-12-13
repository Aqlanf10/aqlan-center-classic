import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MediaRecord } from "../lib/orthocore/types";
import { createDefaultPhotoEditorState } from "../lib/photo-editor-engine";
import { PhotoEditorModal } from "../components/orthocore/PhotoEditorModal";
import {
  AdjustInspectorPanel,
  CropInspectorPanel,
  FilterInspectorPanel,
  MarkupInspectorPanel,
  RetouchInspectorPanel,
} from "../components/orthocore/photo-editor/EditorInspectorPanels";

vi.mock("@/lib/clinicZone", () => ({
  clinicTodayYmd: () => "2026-12-13",
  CLINIC_ZONE_FALLBACK: "Asia/Aden",
}));

const sampleMedia: MediaRecord = {
  id: "doc-101",
  title: "Extraoral Frontal Smile",
  mediaKind: "photo",
  stage: "T0",
  viewType: "frontal_smile",
  captureDate: "2026-12-13",
  uploadDate: "2026-12-13",
  source: "synthetic",
  notes: "",
  originalUrl: "/api/documents/101",
  calibration: { isCalibrated: false, pixelsPerMm: null, source: "none", unit: "mm" },
  editorState: {
    rotationDeg: 0,
    tiltDeg: 0,
    brightness: 100,
    contrast: 100,
    anonymizeBar: { enabled: false, yPct: 24, hPct: 10 },
    annotations: [],
  },
};

describe("Windows-grade PhotoEditorModal & Inspector Panels", () => {
  it("renders studio shell with Windows Photos tabs, Undo/Redo, Compare, Download, and non-destructive Save", () => {
    const htmlAr = renderToStaticMarkup(
      <PhotoEditorModal
        open={true}
        media={sampleMedia}
        allMedia={[sampleMedia]}
        lang="ar"
        onClose={() => {}}
        onSaveDerived={() => {}}
      />,
    );
    expect(htmlAr).toContain("القص والتدوير");
    expect(htmlAr).toContain("الضبط");
    expect(htmlAr).toContain("الفلاتر");
    expect(htmlAr).toContain("الرسم والتعليق");
    expect(htmlAr).toContain("المسح والتمويه");
    expect(htmlAr).toContain("تراجع");
    expect(htmlAr).toContain("إعادة");
    expect(htmlAr).toContain("مقارنة بالأصل");
    expect(htmlAr).toContain("تنزيل");
    expect(htmlAr).toContain("حفظ كنسخة مشتقة");
    expect(htmlAr).toContain("الصورة الأصلية تبقى محفوظة دون أي تعديل");

    const htmlEn = renderToStaticMarkup(
      <PhotoEditorModal
        open={true}
        media={sampleMedia}
        allMedia={[]}
        allowCollage={false}
        lang="en"
        onClose={() => {}}
        onSaveDerived={() => {}}
      />,
    );
    expect(htmlEn).toContain("Crop");
    expect(htmlEn).toContain("Adjust");
    expect(htmlEn).toContain("Filters");
    expect(htmlEn).toContain("Markup");
    expect(htmlEn).toContain("Retouch");
    expect(htmlEn).toContain("Undo");
    expect(htmlEn).toContain("Redo");
    expect(htmlEn).toContain("Save Derived Copy");
    expect(htmlEn).not.toContain("2×2 Board");
  });

  it("renders all 5 inspector panels cleanly with expected Windows Photos controls", () => {
    const state = createDefaultPhotoEditorState();

    const cropHtml = renderToStaticMarkup(
      <CropInspectorPanel
        lang="ar"
        state={state}
        orientedWidth={1600}
        orientedHeight={1200}
        onRotate={() => {}}
        onFlip={() => {}}
        onSelectAspect={() => {}}
        onStraightenChange={() => {}}
        onResizeChange={() => {}}
        onResetCrop={() => {}}
      />,
    );
    expect(cropHtml).toContain("16:9");
    expect(cropHtml).toContain("قلب أفقي");
    expect(cropHtml).toContain("استقامة وميل دقيق");
    expect(cropHtml).toContain("تثبيت النسبة");

    const adjustHtml = renderToStaticMarkup(
      <AdjustInspectorPanel
        lang="ar"
        adjustments={state.adjustments}
        onChange={() => {}}
        onAutoEnhance={() => {}}
        onResetAdjustments={() => {}}
      />,
    );
    expect(adjustHtml).toContain("تحسين تلقائي");
    expect(adjustHtml).toContain("الإبرازات");
    expect(adjustHtml).toContain("الظلال");
    expect(adjustHtml).toContain("الدفء الحراري");
    expect(adjustHtml).toContain("الوضوح والحدّة");

    const filterHtml = renderToStaticMarkup(
      <FilterInspectorPanel
        lang="ar"
        filterPreset="cinema"
        filterIntensity={85}
        thumbnails={{}}
        onSelectFilter={() => {}}
        onIntensityChange={() => {}}
      />,
    );
    expect(filterHtml).toContain("شدة الفلتر");
    expect(filterHtml).toContain("سينمائي");
    expect(filterHtml).toContain("أشعة حادة");
    expect(filterHtml).toContain("عكس الأشعة");

    const markupHtml = renderToStaticMarkup(
      <MarkupInspectorPanel
        lang="ar"
        tool="freehand"
        color="#f43f5e"
        strokeWidth={4}
        opacity={1}
        fontSize={18}
        textInput=""
        annotationCount={2}
        onToolChange={() => {}}
        onColorChange={() => {}}
        onStrokeWidthChange={() => {}}
        onOpacityChange={() => {}}
        onFontSizeChange={() => {}}
        onTextInputChange={() => {}}
        onClearAnnotations={() => {}}
      />,
    );
    expect(markupHtml).toContain("قلم حر");
    expect(markupHtml).toContain("تحديد شفاف");
    expect(markupHtml).toContain("ممحاة");
    expect(markupHtml).toContain("مستطيل");
    expect(markupHtml).toContain("زاوية");

    const retouchHtml = renderToStaticMarkup(
      <RetouchInspectorPanel
        lang="ar"
        state={{ ...state, anonymizeBar: { ...state.anonymizeBar, enabled: true } }}
        retouchTool="spot"
        brushRadius={0.03}
        brushStrength={0.85}
        onRetouchToolChange={() => {}}
        onBrushRadiusChange={() => {}}
        onBrushStrengthChange={() => {}}
        onClearRetouch={() => {}}
        onBackgroundBlurChange={() => {}}
        onAnonymizeChange={() => {}}
      />,
    );
    expect(retouchHtml).toContain("إزالة بقعة");
    expect(retouchHtml).toContain("بكسلة");
    expect(retouchHtml).toContain("تمويه الخلفية التركيزي");
    expect(retouchHtml).toContain("شريط حجب منطقة العينين");
    expect(retouchHtml).toContain("حجب العينين لا يجعل الصورة مجهولة الهوية");
    expect(retouchHtml).not.toContain("شريط إخفاء الهوية للعرض التعليمي");
  });
});
