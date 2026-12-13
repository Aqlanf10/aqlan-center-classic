/** A presentation copy stays in patient documents, not in diagnostic media. */
export const DOCUMENT_EDITOR_COPY_VIEW = "edited_copy";

export function isDocumentEditorCopy(view: string | null | undefined): boolean {
  return view === DOCUMENT_EDITOR_COPY_VIEW;
}

export function documentEditorCopyForm(
  file: File,
  original: { title: string; takenOn: string | null },
  eyeAreaMasked: boolean,
  today: string,
  requestKey?: string,
): FormData {
  const form = new FormData();
  form.set("file", file);
  if (requestKey) form.set("requestKey", requestKey);
  // Keep the clinical media access policy, even when the source was not a photo.
  form.set("kind", "photo");
  form.set("photoView", DOCUMENT_EDITOR_COPY_VIEW);
  form.set("title", eyeAreaMasked ? "نسخة معدلة مع حجب العينين" : `${original.title} (نسخة معدلة)`);
  form.set("takenOn", original.takenOn || today);
  return form;
}
