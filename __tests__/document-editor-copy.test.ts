import { expect, it } from "vitest";
import { DOCUMENT_EDITOR_COPY_VIEW, documentEditorCopyForm, isDocumentEditorCopy } from "../lib/document-editor-copy";

it("uploads a distinct clinical copy without inheriting diagnostic slots or changing its source", () => {
  const source = Object.freeze({ title: "Synthetic source", takenOn: "2026-12-12", photoStage: "initial", photoView: "lateral_ceph", kind: "xray", orthoCaseId: 42 });
  const file = new File(["synthetic raster"], "edited.png", { type: "image/png" });
  const form = documentEditorCopyForm(file, source, false, "2026-12-13", "synthetic-key");
  expect(Object.fromEntries(form)).toEqual({
    file, kind: "photo", photoView: DOCUMENT_EDITOR_COPY_VIEW,
    title: "Synthetic source (نسخة معدلة)", takenOn: "2026-12-12", requestKey: "synthetic-key",
  });
  expect(isDocumentEditorCopy(String(form.get("photoView")))).toBe(true);
  expect(isDocumentEditorCopy(source.photoView)).toBe(false);
});

it("does not reuse the original metadata title for an eye-area-masked copy", () => {
  const form = documentEditorCopyForm(new File(["fake"], "edited.png"), { title: "Synthetic record title", takenOn: null }, true, "2026-12-13");
  expect(form.get("title")).toBe("نسخة معدلة مع حجب العينين");
  expect(form.get("takenOn")).toBe("2026-12-13");
});
