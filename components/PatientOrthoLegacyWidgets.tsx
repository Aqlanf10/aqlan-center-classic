"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AssessmentOwnerV2 } from "@/lib/ortho-assessment-owner-v2";
import {
  ELASTIC_LABEL,
  archwireChoices,
  nextAdjustmentDate,
  usesArchwires,
  type Appliance,
  type Arches,
  type CaseStatus,
  type ElasticClass,
  type OrthoPhase,
  type RetainerType,
  type SlotSize,
} from "@/lib/ortho";
import {
  PHOTO_STAGE_LABEL,
  PHOTO_VIEW_LABEL,
  buildComparison,
  fullPhotoSetCheck,
  savedFullPhotoSetHistory,
  suggestPhotoStage,
  type PhotoStage,
  type PhotoView,
  type StagePhoto,
} from "@/lib/ortho-photos";
import { friendlyDateLong } from "@/lib/reminders";
import { checkOrthoSessionDraft, type LegacyFinancialMode } from "@/lib/ortho-baseline";
import { useSession, type SessionInfo } from "./SessionProvider";

export type PhotoTiming = "before" | "during" | "after" | "general";

export const PHOTO_TIMING_LABEL: Record<PhotoTiming, string> = {
  before: "قبل الإجراء",
  during: "أثناء الإجراء",
  after: "بعد الإجراء",
  general: "عامة للجلسة",
};

function buildTighteningPhotoNote(input: {
  timing: PhotoTiming;
  note?: string;
  isDerived?: boolean;
  derivedFromDocId?: number | null;
}): string {
  const parts: string[] = [`[timing:${input.timing}]`];
  if (input.isDerived) {
    parts.push(
      input.derivedFromDocId ? `[derived:${input.derivedFromDocId}]` : "[derived]",
    );
  }
  if (input.note && input.note.trim()) {
    parts.push(input.note.trim());
  }
  return parts.join(" ");
}

interface Draft {
  active: boolean;
  busy: boolean;
  uncertain: boolean;
  values: Map<string, unknown>;
  edits: Set<string>;
  urls: Set<string>;
  strategyView: Set<string>;
  activate: () => void;
  trackEdit: (name: string, previous: unknown, next: unknown) => void;
  markUncertain: () => void;
}

interface Mutation {
  active: boolean;
  draft: Draft;
  sequence: number;
}

interface MutationOwnerScope {
  active: boolean;
  denied: boolean;
  mutationSequence: number;
  mutations: Set<Mutation>;
}

function makeDraft(): Draft {
  const draft: Draft = {
    active: true,
    busy: false,
    uncertain: false,
    values: new Map(),
    edits: new Set(),
    urls: new Set(),
    strategyView: new Set(),
    activate: () => {
      draft.active = true;
    },
    trackEdit: (name, previous, next) => {
      if (!Object.is(previous, next)) draft.edits.add(name);
    },
    markUncertain: () => {
      draft.uncertain = true;
      draft.busy = false;
    },
  };
  return draft;
}

function currentMutation(owner: MutationOwnerScope, operation: Mutation | null | undefined): boolean {
  return Boolean(operation && owner.active && !owner.denied && operation.active && owner.mutations.has(operation));
}

function beginMutation(owner: MutationOwnerScope, draft: Draft, allowed: boolean): Mutation | null {
  if (!allowed || !owner.active || owner.denied || !draft.active || draft.busy || draft.uncertain) {
    return null;
  }
  draft.busy = true;
  owner.mutationSequence += 1;
  const operation: Mutation = {
    active: true,
    draft,
    sequence: owner.mutationSequence,
  };
  owner.mutations.add(operation);
  return operation;
}

function beginRetryMutation(owner: MutationOwnerScope, draft: Draft, allowed: boolean): Mutation | null {
  if (!allowed || !owner.active || owner.denied || !draft.active || draft.busy) {
    return null;
  }
  draft.uncertain = false;
  draft.busy = true;
  owner.mutationSequence += 1;
  const operation: Mutation = {
    active: true,
    draft,
    sequence: owner.mutationSequence,
  };
  owner.mutations.add(operation);
  return operation;
}

function endMutation(owner: MutationOwnerScope, operation: Mutation): void {
  operation.active = false;
  owner.mutations.delete(operation);
  operation.draft.busy = false;
}

interface CapturedTighteningPhoto {
  originalFile: File;
  derivedFile?: File | null;
  previewUrl: string;
  view: PhotoView | "";
  timing: PhotoTiming;
  note: string;
}

function TighteningCameraStudio({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (captured: CapturedTighteningPhoto) => void;
}) {
  if (!open) return null;
  return (
    <div role="dialog" aria-label="كاميرا الجلسة" className="mt-2 rounded-xl border border-slate-200 bg-white p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-navy-900">التقاط صور جلسة الشدّ</span>
        <button type="button" onClick={onClose} className="text-slate-500 hover:text-slate-800">
          إغلاق
        </button>
      </div>
    </div>
  );
}

const OTHER_WIRE = "__other__";

export interface LegacySessionPhoto {
  id: number;
  title: string;
  isImage: boolean;
  photoStage: string | null;
  photoView: string | null;
  takenOn: string | null;
  note?: string | null;
}

export interface LegacyAdjustment {
  id: number;
  visitId: number | null;
  visitSigned: boolean;
  doneOn: string;
  phase: OrthoPhase | null;
  upperWire: string | null;
  lowerWire: string | null;
  elastics: ElasticClass;
  elasticNote: string | null;
  done: string | null;
  nextWeeks: number;
  note: string | null;
  recordedBy: string;
  photos: LegacySessionPhoto[];
}

export interface LegacyOrthoCase {
  id: number;
  appliance: Appliance;
  arches: Arches;
  slot: SlotSize;
  bracketSystem: string | null;
  status: CaseStatus;
  phase: OrthoPhase;
  startDate: string;
  plannedMonths: number;
  upperWire: string | null;
  lowerWire: string | null;
  planId: number | null;
  retainer: RetainerType | null;
  retainerOn: string | null;
  note: string | null;
  closedAt: string | null;
  closedBy: string | null;
  closedNote: string | null;
  baselineKind: "legacy" | null;
  baselineRecordedAt: string | null;
  elastics: string | null;
  responsibleDoctorName: string | null;
  legacyFinancialMode: LegacyFinancialMode | null;
  remainingObjectives: string | null;
  photosVisible?: boolean;
  adjustments: LegacyAdjustment[];
  progress: {
    monthsElapsed: number;
    monthsPlanned: number;
    monthsRemaining: number;
    percent: number;
    overdue: boolean;
    adjustments: number;
    lastAdjustment: string | null;
    daysSinceLast: number | null;
  };
}

interface QueuedPhoto {
  file: File;
  derivedFile?: File | null;
  preview: string;
  view: PhotoView | "";
  timing?: PhotoTiming;
  note?: string;
}

type OrthoOwner = {
  active: boolean;
  denied: boolean;
  clinical: boolean;
  contact: boolean;
  standalone: boolean;
  readSequence: number;
  mutationSequence: number;
  denialSequence: number;
  controller: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  cases: LegacyOrthoCase[];
  drafts: Map<string, Draft>;
  mutations: Set<Mutation>;
  assessments: Map<number, AssessmentOwnerV2>;
  deny: () => void;
  activate: () => void;
  activateStandaloneDraft: (key: string, draft: Draft) => void;
  retire: () => void;
  clearTimer: () => void;
};

const OrthoOwnerContext = createContext<OrthoOwner | null>(null);

function draftFor(owner: OrthoOwner, key: string): Draft {
  let draft = owner.drafts.get(key);
  if (!draft) {
    draft = makeDraft();
    owner.drafts.set(key, draft);
  }
  return draft;
}

function disposeDraft(owner: OrthoOwner, key: string) {
  const draft = owner.drafts.get(key);
  if (!draft) return;
  draft.active = false;
  for (const url of draft.urls) URL.revokeObjectURL(url);
  draft.urls.clear();
  draft.values.clear();
  draft.edits.clear();
  draft.strategyView.clear();
  owner.drafts.delete(key);
}

function retireOwner(owner: OrthoOwner) {
  owner.active = false;
  owner.clinical = false;
  owner.contact = false;
  owner.readSequence++;
  owner.denialSequence++;
  owner.controller?.abort();
  owner.cases = [];
  if (owner.timer !== null) clearTimeout(owner.timer);
  for (const operation of owner.mutations) operation.active = false;
  for (const key of owner.drafts.keys()) disposeDraft(owner, key);
  for (const assessment of owner.assessments.values()) assessment.retire();
  owner.assessments.clear();
}

function makeOwner(standalone = false): OrthoOwner {
  const owner: OrthoOwner = {
    active: false,
    denied: false,
    clinical: standalone,
    contact: standalone,
    standalone,
    readSequence: 0,
    mutationSequence: 0,
    denialSequence: 0,
    controller: null,
    timer: null,
    cases: [],
    drafts: new Map(),
    assessments: new Map(),
    mutations: new Set(),
    deny: () => {},
    activate: () => {
      owner.active = true;
    },
    activateStandaloneDraft: (key, draft) => {
      owner.active = true;
      owner.clinical = true;
      owner.contact = true;
      draft.activate();
      owner.drafts.set(key, draft);
    },
    retire: () => retireOwner(owner),
    clearTimer: () => {
      if (owner.timer !== null) {
        clearTimeout(owner.timer);
        owner.timer = null;
      }
    },
  };
  return owner;
}

function makeViewLease() {
  let active = false;
  return {
    get active() {
      return active;
    },
    activate: () => {
      active = true;
    },
    retire: () => {
      active = false;
    },
  };
}

function sessionScope(session: SessionInfo | null) {
  return JSON.stringify(session ? [session.username, session.role, session.permissions ?? null] : null);
}

function mayUpload(session: SessionInfo | null) {
  return (
    !!session?.username?.trim() &&
    (session.role === "admin" ||
      session.role === "reception" ||
      (session.role === "doctor" && session.permissions?.canUploadXrays === true))
  );
}

function useOrthoDraft(key: string, patientId?: number, caseId?: number) {
  const parent = useContext(OrthoOwnerContext);
  const session = useSession();
  const authority = sessionScope(session);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fallback = useMemo(() => makeOwner(true), [authority, patientId, caseId]);
  const owner = parent ?? fallback;
  const draft = draftFor(owner, key);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const lease = useMemo(() => makeViewLease(), [owner, draft]);
  const [, render] = useState(0);

  useLayoutEffect(() => {
    if (!parent) owner.activateStandaloneDraft(key, draft);
    lease.activate();
    return () => {
      lease.retire();
      if (!parent) owner.retire();
    };
  }, [owner, parent, lease, draft, key]);

  const redraw = () => {
    if (lease.active && owner.active) render((value) => value + 1);
  };
  const editable = () =>
    lease.active && owner.active && owner.clinical && !owner.denied && draft.active && !draft.busy && !draft.uncertain;

  const field = <T,>(name: string, initial: T | (() => T)): [T, (value: T | ((before: T) => T)) => void] => {
    if (!draft.values.has(name)) {
      draft.values.set(name, typeof initial === "function" ? (initial as () => T)() : initial);
    }
    return [
      draft.values.get(name) as T,
      (update) => {
        if (!editable()) return;
        const previous = draft.values.get(name) as T;
        const next = typeof update === "function" ? (update as (before: T) => T)(previous) : update;
        draft.trackEdit(name, previous, next);
        draft.values.set(name, next);
        redraw();
      },
    ];
  };

  const caseGranted = () =>
    owner.active &&
    !owner.denied &&
    owner.clinical &&
    (caseId === undefined || owner.standalone || owner.cases.some((row) => row.id === caseId));

  return {
    owner,
    draft,
    session,
    editable,
    field,
    caseGranted,
    viewActive: () => lease.active && caseGranted(),
    commit: (name: string, value: unknown) => {
      if (!owner.active || owner.denied || !draft.active) return;
      draft.values.set(name, value);
      redraw();
    },
    begin: (allowed = true) => {
      if (!lease.active) return null;
      const operation = beginMutation(owner, draft, allowed && caseGranted());
      redraw();
      return operation;
    },
    beginRetry: (allowed = true) => {
      const operation = beginRetryMutation(owner, draft, allowed && lease.active && caseGranted());
      redraw();
      return operation;
    },
    current: (operation: Mutation) => currentMutation(owner, operation),
    checkHeaders: (response: Response, operation: Mutation) => {
      if (!currentMutation(owner, operation)) return false;
      if (response.status === 401 || response.status === 403) {
        owner.deny();
        return false;
      }
      return true;
    },
    uncertain: () => {
      draft.markUncertain();
      redraw();
    },
    finish: (operation: Mutation) => {
      endMutation(owner, operation);
      redraw();
    },
    release: (url: string) => {
      if (draft.urls.delete(url)) URL.revokeObjectURL(url);
    },
  };
}

function UncertainWrite({ draft }: { draft: Draft }) {
  return draft.uncertain ? (
    <p role="alert" data-testid="ortho-write-uncertain" className="mt-2 text-xs font-bold text-amber-900">
      تعذّر تأكيد نتيجة الطلب السابق. قد يكون نُفّذ؛ راجع السجل بعد إعادة التحميل قبل فتح نموذج جديد. إعادة التحميل لا تعيد إرسال الطلب.
    </p>
  ) : null;
}

function wireSelect({
  label,
  otherLabel,
  choices,
  disabled,
  value,
  onChange,
  other,
  onOtherChange,
}: {
  label: string;
  otherLabel: string;
  choices: ReturnType<typeof archwireChoices>;
  disabled: boolean;
  value: string;
  onChange(value: string): void;
  other: boolean;
  onOtherChange(other: boolean): void;
}) {
  return (
    <>
      <select
        disabled={disabled}
        value={other ? OTHER_WIRE : value}
        aria-label={label}
        dir="ltr"
        onChange={(event) => {
          if (event.target.value === OTHER_WIRE) {
            onOtherChange(true);
            onChange("");
            return;
          }
          onOtherChange(false);
          onChange(event.target.value);
        }}
        className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-mono"
      >
        <option value="">— بلا تغيير —</option>
        {choices.recorded.length ? (
          <optgroup label="مسجّل سابقًا">
            {choices.recorded.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </optgroup>
        ) : null}
        {choices.sequence.length ? (
          <optgroup label="تسلسل الشق المعتاد">
            {choices.sequence.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </optgroup>
        ) : null}
        {choices.groups.map((group) => (
          <optgroup key={group.id} label={group.label}>
            {group.codes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </optgroup>
        ))}
        <option value={OTHER_WIRE}>آخر (اكتبه)…</option>
      </select>
      {other && !disabled ? (
        <input
          type="text"
          dir="ltr"
          maxLength={40}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-label={otherLabel}
          placeholder="مثل 018×025 SS"
          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-mono"
        />
      ) : null}
    </>
  );
}

export function AdjustmentForm({
  caseRow,
  today,
  patientId,
  onSaved,
  onError,
}: {
  caseRow: LegacyOrthoCase;
  today: string;
  wires: { code: string }[];
  patientId: number;
  onSaved: (result: {
    adjustmentId: number;
    caseId: number;
    doneOn: string;
    nextWeeks: number;
    photosUploaded: number;
    visitId: number | null;
  }) => void;
  onError: (message: string | null) => void;
}) {
  const form = useOrthoDraft(`adjust:${caseRow.id}`, patientId, caseRow.id);
  const [doneOn, setDoneOn] = form.field("doneOn", today);
  const [upperWire, setUpperWire] = form.field("upperWire", caseRow.upperWire ?? "");
  const [lowerWire, setLowerWire] = form.field("lowerWire", caseRow.lowerWire ?? "");
  const [removeUpperWire, setRemoveUpperWire] = form.field("removeUpperWire", false);
  const [removeLowerWire, setRemoveLowerWire] = form.field("removeLowerWire", false);
  const [upperWireOther, setUpperWireOther] = form.field("upperWireOther", false);
  const [lowerWireOther, setLowerWireOther] = form.field("lowerWireOther", false);
  const previousAdjustment = caseRow.adjustments[0] ?? null;
  const baselineElasticNote = previousAdjustment ? "" : caseRow.elastics?.trim() ?? "";
  const [elastics, setElastics] = form.field<ElasticClass | "">(
    "elastics",
    previousAdjustment?.elastics ?? (baselineElasticNote ? "" : "none"),
  );
  const [elasticNote, setElasticNote] = form.field(
    "elasticNote",
    previousAdjustment ? previousAdjustment.elasticNote ?? "" : baselineElasticNote,
  );
  const [done, setDone] = form.field("done", "");
  const [nextWeeks, setNextWeeks] = form.field("nextWeeks", String(previousAdjustment?.nextWeeks ?? 4));
  const saving = form.draft.busy;
  const [queue, setQueue] = form.field<QueuedPhoto[]>("queue", []);
  const [stage, setStage] = form.field<PhotoStage>("stage", () =>
    suggestPhotoStage({
      date: today,
      startDate: caseRow.startDate,
      phase: caseRow.phase,
      isFirstSession: caseRow.adjustments.length === 0,
    }),
  );
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const [liveCameraOpen, setLiveCameraOpen] = useState(false);
  const [pendingRetry, setPendingRetry] = useState<{
    adjustmentId: number;
    visitId: number | null;
    photos: QueuedPhoto[];
  } | null>(null);
  const [retryingPhotos, setRetryingPhotos] = useState(false);

  const addFiles = (files: FileList | null) => {
    if (!files || !form.editable() || !mayUpload(form.session)) return;
    const added: QueuedPhoto[] = [];
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) continue;
      const preview = URL.createObjectURL(file);
      form.draft.urls.add(preview);
      added.push({ file, preview, view: "", timing: "during", note: "" });
    }
    if (added.length > 0) setQueue((current) => [...current, ...added]);
  };

  const uploadQueuedPhoto = async (
    photo: QueuedPhoto,
    adjustmentId: number,
    operation?: Parameters<typeof form.current>[0],
  ): Promise<"ok" | "failed" | "aborted"> => {
    const timing: PhotoTiming = photo.timing ?? "during";
    const origForm = new FormData();
    origForm.set("file", photo.file);
    origForm.set("kind", "photo");
    origForm.set("title", `صورة جلسة ${friendlyDateLong(doneOn)}`);
    origForm.set("takenOn", doneOn);
    origForm.set("orthoCaseId", String(caseRow.id));
    origForm.set("adjustmentId", String(adjustmentId));
    origForm.set("photoStage", stage);
    if (photo.view) origForm.set("photoView", photo.view);
    const structuredNote = buildTighteningPhotoNote({ timing, note: photo.note, isDerived: false });
    if (structuredNote) origForm.set("note", structuredNote);
    const origRes = await fetch(`/api/patients/${patientId}/documents`, { method: "POST", body: origForm });
    if (operation !== undefined && !form.checkHeaders(origRes, operation)) return "aborted";
    if (!origRes.ok) return "failed";

    if (photo.derivedFile) {
      const origPayload = await origRes.json().catch(() => null);
      if (operation !== undefined && !form.current(operation)) return "aborted";
      const origDocId = Number.isInteger(origPayload?.id) ? Number(origPayload.id) : null;
      const derivedForm = new FormData();
      derivedForm.set("file", photo.derivedFile);
      derivedForm.set("kind", "photo");
      derivedForm.set("title", `صورة جلسة معدّلة ${friendlyDateLong(doneOn)}`);
      derivedForm.set("takenOn", doneOn);
      derivedForm.set("orthoCaseId", String(caseRow.id));
      derivedForm.set("adjustmentId", String(adjustmentId));
      derivedForm.set("photoStage", stage);
      if (photo.view) derivedForm.set("photoView", photo.view);
      derivedForm.set(
        "note",
        buildTighteningPhotoNote({ timing, note: photo.note, isDerived: true, derivedFromDocId: origDocId }),
      );
      const derivedRes = await fetch(`/api/patients/${patientId}/documents`, { method: "POST", body: derivedForm });
      if (operation !== undefined && !form.checkHeaders(derivedRes, operation)) return "aborted";
      if (!derivedRes.ok) return "failed";
    }
    return "ok";
  };

  const retryFailedUploads = async () => {
    if (!pendingRetry || retryingPhotos) return;
    setRetryingPhotos(true);
    onError(null);
    let uploaded = 0;
    const stillFailed: QueuedPhoto[] = [];
    for (const photo of pendingRetry.photos) {
      try {
        const result = await uploadQueuedPhoto(photo, pendingRetry.adjustmentId);
        if (result === "ok") {
          uploaded++;
          form.release(photo.preview);
        } else {
          stillFailed.push(photo);
        }
      } catch {
        stillFailed.push(photo);
      }
    }
    setRetryingPhotos(false);
    if (stillFailed.length === 0) {
      const doneRetry = pendingRetry;
      setPendingRetry(null);
      onSaved({
        adjustmentId: doneRetry.adjustmentId,
        caseId: caseRow.id,
        doneOn,
        nextWeeks: Number(nextWeeks),
        photosUploaded: uploaded,
        visitId: doneRetry.visitId,
      });
    } else {
      setPendingRetry({ ...pendingRetry, photos: stillFailed });
      onError(`تم رفع ${uploaded} صورة وتبقّى ${stillFailed.length} صورة — يمكنك إعادة المحاولة دون تكرار الشدّة.`);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!elastics) {
      if (form.editable()) onError("اختر صنف المطاطات لهذه الجلسة؛ وصف خط الأساس لا يحدّد الصنف تلقائيًا.");
      return;
    }
    const sessionDraft = {
      upperWire: removeUpperWire ? "" : upperWire,
      lowerWire: removeLowerWire ? "" : lowerWire,
      ...(removeUpperWire ? { upperWireAction: "remove" as const } : {}),
      ...(removeLowerWire ? { lowerWireAction: "remove" as const } : {}),
      elastics,
      elasticNote,
      done,
      nextWeeks: Number(nextWeeks),
    };
    const checked = checkOrthoSessionDraft({ ...sessionDraft, caseId: caseRow.id });
    if (!checked.ok) {
      if (form.editable()) onError(checked.message);
      return;
    }
    const operation = form.begin(caseRow.status === "active" || caseRow.status === "retention");
    if (!operation) return;
    const submittedPhotos = [...queue];
    onError(null);
    try {
      const response = await fetch(`/api/ortho/${caseRow.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doneOn, ...sessionDraft }),
      });
      if (!form.checkHeaders(response, operation)) return;
      const payload = await response.json().catch(() => null);
      if (!form.current(operation)) return;
      if (!response.ok) {
        if (response.status >= 500) form.uncertain();
        onError(payload?.message ?? "تعذّر التسجيل.");
        return;
      }
      const adjustmentId = payload?.id;
      if (!Number.isSafeInteger(adjustmentId) || adjustmentId <= 0) {
        form.uncertain();
        onError("تم قبول الطلب دون مرجع شدّة يمكن التحقق منه. راجع السجل قبل أي محاولة جديدة.");
        return;
      }
      const visitId = Number.isInteger(payload?.visitId) && payload.visitId > 0 ? Number(payload.visitId) : null;
      let uploaded = 0;
      const succeededPhotos: QueuedPhoto[] = [];
      const failedPhotos: QueuedPhoto[] = [];
      for (const photo of submittedPhotos) {
        if (!form.current(operation)) return;
        if (!form.caseGranted() || !mayUpload(form.session)) {
          form.uncertain();
          onError("سُجّلت الشدّة؛ توقف رفع الصور حتى مراجعة الصلاحية والسجل. لا تعِد تسجيل الشدّة.");
          return;
        }
        try {
          const result = await uploadQueuedPhoto(photo, adjustmentId, operation);
          if (result === "aborted" || !form.current(operation)) return;
          if (result === "ok") {
            uploaded++;
            succeededPhotos.push(photo);
          } else {
            failedPhotos.push(photo);
          }
        } catch {
          if (!form.current(operation)) return;
          failedPhotos.push(photo);
        }
      }
      if (!form.current(operation)) return;
      for (const photo of succeededPhotos) form.release(photo.preview);
      if (failedPhotos.length > 0) {
        setPendingRetry({ adjustmentId, visitId, photos: failedPhotos });
        onError(`رُفعت ${uploaded} صورة وفشل ${failedPhotos.length} — أعد المحاولة من المستندات.`);
      }
      form.commit("queue", []);
      onSaved({
        adjustmentId,
        caseId: caseRow.id,
        doneOn,
        nextWeeks: Number(nextWeeks),
        photosUploaded: uploaded,
        visitId,
      });
    } catch {
      if (form.current(operation)) {
        form.uncertain();
        onError("تعذّر تأكيد نتيجة تسجيل الشدّة. راجع السجل قبل تكرارها.");
      }
    } finally {
      form.finish(operation);
    }
  };

  const choices = archwireChoices(caseRow.slot, [upperWire, lowerWire, caseRow.upperWire, caseRow.lowerWire]);
  const savedPhotoHistory = savedFullPhotoSetHistory({
    patientId,
    orthoCaseId: caseRow.id,
    adjustments: caseRow.adjustments,
    today,
    asOfDate: doneOn,
    photosVisible: form.caseGranted() ? caseRow.photosVisible : undefined,
  });
  const fullSet =
    savedPhotoHistory.status === "ready"
      ? fullPhotoSetCheck({
          sessionDate: doneOn,
          startDate: caseRow.startDate,
          lastFullSetDate: savedPhotoHistory.latest?.takenOn ?? null,
          intervalMonths: 6,
          phase: caseRow.phase,
          capturedViews: queue.map((photo) => photo.view).filter((view): view is PhotoView => view !== ""),
        })
      : null;

  return (
    <form onSubmit={submit} className="rounded-2xl border border-brand-orange bg-orange-50/50 p-4 shadow-xs">
      <p className="mb-2 text-xs font-black text-slate-800">تسجيل شدّة وتعديل جديد</p>
      <UncertainWrite draft={form.draft} />

      {usesArchwires(caseRow.appliance) ? (
        <div className="mb-2 flex flex-wrap gap-2">
          <label className="min-w-[9rem] flex-1">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">
              السلك العلوي {caseRow.upperWire ? `(الحالي ${caseRow.upperWire})` : ""}
            </span>
            {wireSelect({
              label: "السلك العلوي",
              otherLabel: "سلك علوي آخر",
              choices,
              disabled: removeUpperWire,
              value: upperWire,
              onChange: setUpperWire,
              other: upperWireOther,
              onOtherChange: setUpperWireOther,
            })}
            <span className="mt-1 block text-xs">
              <input
                type="checkbox"
                aria-label="إزالة السلك العلوي"
                checked={removeUpperWire}
                onChange={(event) => setRemoveUpperWire(event.target.checked)}
              />{" "}
              إزالة السلك العلوي صراحةً
            </span>
          </label>
          <label className="min-w-[9rem] flex-1">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">
              السلك السفلي {caseRow.lowerWire ? `(الحالي ${caseRow.lowerWire})` : ""}
            </span>
            {wireSelect({
              label: "السلك السفلي",
              otherLabel: "سلك سفلي آخر",
              choices,
              disabled: removeLowerWire,
              value: lowerWire,
              onChange: setLowerWire,
              other: lowerWireOther,
              onOtherChange: setLowerWireOther,
            })}
            <span className="mt-1 block text-xs">
              <input
                type="checkbox"
                aria-label="إزالة السلك السفلي"
                checked={removeLowerWire}
                onChange={(event) => setRemoveLowerWire(event.target.checked)}
              />{" "}
              إزالة السلك السفلي صراحةً
            </span>
          </label>
        </div>
      ) : null}

      {baselineElasticNote ? (
        <p
          role="status"
          data-testid="adjustment-baseline-elastics"
          className="mb-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-950"
        >
          وصف المطاطات المحفوظ في خط الأساس: {baselineElasticNote}. اختر الصنف لهذه الجلسة، أو «بلا مطاطات» إذا لم تعد تُستخدم. لا يُستنتج الصنف من الوصف.
        </p>
      ) : null}

      <div className="mb-2 flex flex-wrap gap-2">
        <label className="min-w-[8rem] flex-1">
          <span className="mb-1 block text-[10px] font-bold text-slate-500">المطاطات</span>
          <select
            value={elastics}
            onChange={(event) => {
              const value = event.target.value as ElasticClass | "";
              setElastics(value);
              if (value === "none") setElasticNote("");
            }}
            aria-label="صنف المطاطات"
            required
            className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
          >
            {baselineElasticNote ? <option value="">— اختر الصنف دون تغيير الوصف المحفوظ —</option> : null}
            {(Object.keys(ELASTIC_LABEL) as ElasticClass[]).map((value) => (
              <option key={value} value={value}>
                {ELASTIC_LABEL[value]}
              </option>
            ))}
          </select>
        </label>
        {elastics !== "none" || elasticNote ? (
          <label className="min-w-[9rem] flex-1">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">وصف المطاطات</span>
            <input
              value={elasticNote}
              onChange={(event) => setElasticNote(event.target.value)}
              aria-label="وصف المطاطات"
              placeholder="3/16 خفيفة — ليلًا"
              className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
            />
          </label>
        ) : null}
      </div>

      <label className="mb-2 block">
        <span className="mb-1 block text-[10px] font-bold text-slate-500">ما نُفّذ</span>
        <input
          value={done}
          onChange={(event) => setDone(event.target.value)}
          aria-label="ما نُفّذ في الشدّة"
          placeholder="تبديل السلك وربط الأربطة وتثبيت المطاطات"
          className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
        />
      </label>

      <div className="mb-2 rounded-xl border border-slate-200 bg-white p-3">
        <p className="mb-1.5 text-xs font-black text-slate-700">صور الجلسة والكاميرا</p>
        {caseRow.photosVisible === false ? (
          <p role="status" className="mb-1.5 text-[10px] text-slate-600">
            صور الجلسات السابقة محجوبة حسب صلاحياتك؛ لا يمكن تقييم اكتمال التوثيق الصوري.
          </p>
        ) : null}
        {savedPhotoHistory.status === "unknown" && caseRow.photosVisible !== false ? (
          <p role="status" data-testid="ortho-photo-history-unknown" className="mb-1.5 text-[10px] text-slate-600">
            تعذّر تأكيد اكتمال مجموعات الصور المحفوظة من البيانات المتاحة؛ لا يعني ذلك عدم وجود صور.
          </p>
        ) : null}
        {queue.length > 0 ? (
          <p data-testid="ortho-photo-queue-preview" className="mb-1.5 text-[10px] text-slate-500">
            الصور المختارة معاينة فقط؛ لا تُعد مجموعة محفوظة حتى تظهر في السجل بعد نجاح الرفع.
          </p>
        ) : null}
        {fullSet?.required ? (
          <p className="mb-1.5 rounded-lg bg-amber-50 px-2 py-1 text-[10px] font-bold text-amber-800">
            {fullSet.reason}
            {fullSet.missingViews.length > 0
              ? ` — ناقص: ${fullSet.missingViews.map((view) => PHOTO_VIEW_LABEL[view]).join("، ")}`
              : ""}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={saving || form.draft.uncertain || !mayUpload(form.session)}
            onClick={() => {
              if (form.editable() && mayUpload(form.session)) setLiveCameraOpen(true);
            }}
            className="min-w-[10rem] flex-1 rounded-xl bg-brand-navy py-2.5 text-xs font-black text-white hover:opacity-95"
          >
            كاميرا حية (هاتف / كمبيوتر / USB)
          </button>
          <button
            type="button"
            disabled={saving || form.draft.uncertain || !mayUpload(form.session)}
            onClick={() => {
              if (form.editable() && mayUpload(form.session)) cameraInput.current?.click();
            }}
            className="rounded-xl bg-navy-800 px-4 py-2.5 text-xs font-black text-white hover:bg-navy-900"
          >
            التقط بالكاميرا الآن
          </button>
          <button
            type="button"
            disabled={saving || form.draft.uncertain || !mayUpload(form.session)}
            onClick={() => {
              if (form.editable() && mayUpload(form.session)) galleryInput.current?.click();
            }}
            className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            اختيار من المعرض
          </button>
        </div>

        {pendingRetry && pendingRetry.photos.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-950">
            <span className="font-bold">
              تم حفظ الشدّة #{pendingRetry.adjustmentId}؛ تبقّت {pendingRetry.photos.length} صورة لم تُرفع بسبب الاتصال.
            </span>
            <button
              type="button"
              disabled={retryingPhotos}
              onClick={() => void retryFailedUploads()}
              className="rounded-lg bg-brand-orange px-3 py-1 font-bold text-white hover:opacity-95 disabled:opacity-50"
            >
              {retryingPhotos ? "جاري إعادة الرفع..." : "إعادة رفع الصور المتبقية فقط"}
            </button>
          </div>
        ) : null}

        <TighteningCameraStudio
          open={liveCameraOpen}
          onClose={() => setLiveCameraOpen(false)}
          onConfirm={(captured) => {
            form.draft.urls.add(captured.previewUrl);
            setQueue((current) => [
              ...current,
              {
                file: captured.originalFile,
                derivedFile: captured.derivedFile,
                preview: captured.previewUrl,
                view: captured.view,
                timing: captured.timing,
                note: captured.note,
              },
            ]);
          }}
        />

        <input
          ref={cameraInput}
          type="file"
          accept="image/*"
          capture="environment"
          aria-label="كاميرا الجلسة"
          className="sr-only"
          onChange={(event) => {
            addFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <input
          ref={galleryInput}
          type="file"
          accept="image/*"
          multiple
          aria-label="اختيار صور"
          className="sr-only"
          onChange={(event) => {
            addFiles(event.target.files);
            event.target.value = "";
          }}
        />

        <label className="mt-2 block">
          <span className="mb-1 block text-[10px] font-bold text-slate-500">دور الصور المرفوعة</span>
          <select
            value={stage}
            onChange={(event) => setStage(event.target.value as PhotoStage)}
            aria-label="دور صور الجلسة"
            className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
          >
            {(Object.keys(PHOTO_STAGE_LABEL) as PhotoStage[]).map((value) => (
              <option key={value} value={value}>
                {PHOTO_STAGE_LABEL[value]}
              </option>
            ))}
          </select>
        </label>

        {queue.length > 0 ? (
          <ul className="mt-2 space-y-2">
            {queue.map((photo, index) => (
              <li key={photo.preview} className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50 p-2">
                <div className="flex flex-wrap items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={photo.preview} alt="صورة الجلسة" referrerPolicy="no-referrer" className="h-12 w-12 rounded-lg object-cover" />
                  <select
                    value={photo.view}
                    onChange={(event) => {
                      const view = event.target.value as PhotoView | "";
                      setQueue((current) =>
                        current.map((row, rowIndex) => (rowIndex === index ? { ...row, view } : row)),
                      );
                    }}
                    aria-label="وجه الصورة"
                    className="min-w-[8rem] flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
                  >
                    <option value="">— وجه الصورة (اختياري) —</option>
                    {(Object.keys(PHOTO_VIEW_LABEL) as PhotoView[]).map((view) => (
                      <option key={view} value={view}>
                        {PHOTO_VIEW_LABEL[view]}
                      </option>
                    ))}
                  </select>
                  <select
                    value={photo.timing ?? "during"}
                    onChange={(event) => {
                      const timing = event.target.value as PhotoTiming;
                      setQueue((current) =>
                        current.map((row, rowIndex) => (rowIndex === index ? { ...row, timing } : row)),
                      );
                    }}
                    aria-label="توقيت الصورة"
                    className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
                  >
                    {(["before", "during", "after"] as PhotoTiming[]).map((t) => (
                      <option key={t} value={t}>
                        {PHOTO_TIMING_LABEL[t]}
                      </option>
                    ))}
                  </select>
                  {photo.derivedFile ? (
                    <span className="px-1.5 py-0.5 text-[10px] font-bold text-teal-800">أصل + مشتقة</span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      if (!form.editable()) return;
                      form.release(photo.preview);
                      setQueue((current) => current.filter((_, rowIndex) => rowIndex !== index));
                    }}
                    className="text-[11px] font-bold text-red-500"
                  >
                    حذف
                  </button>
                </div>
                <input
                  type="text"
                  value={photo.note ?? ""}
                  onChange={(event) => {
                    const note = event.target.value;
                    setQueue((current) =>
                      current.map((row, rowIndex) => (rowIndex === index ? { ...row, note } : row)),
                    );
                  }}
                  aria-label="ملاحظة الصورة"
                  placeholder="ملاحظة مستقلة لهذه الصورة (اختياري)..."
                  maxLength={220}
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px]"
                />
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="mb-2 flex flex-wrap gap-2">
        <label className="min-w-[9rem] flex-1">
          <span className="mb-1 block text-[10px] font-bold text-slate-500">تاريخ الشدّة</span>
          <input
            type="date"
            value={doneOn}
            onChange={(event) => setDoneOn(event.target.value)}
            aria-label="تاريخ الشدّة"
            className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
          />
        </label>
        <label className="w-36">
          <span className="mb-1 block text-[10px] font-bold text-slate-500">القادمة بعد (أسابيع)</span>
          <input
            value={nextWeeks}
            onChange={(event) => setNextWeeks(event.target.value)}
            aria-label="أسابيع حتى الشدّة القادمة"
            inputMode="numeric"
            dir="ltr"
            className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs font-mono tabular-nums"
          />
        </label>
      </div>
      <p className="mb-2 text-[10px] text-slate-500">
        {Number.isInteger(Number(nextWeeks)) && Number(nextWeeks) >= 1 && Number(nextWeeks) <= 52
          ? `الموعد المقترح: ${friendlyDateLong(nextAdjustmentDate(doneOn, Number(nextWeeks)))}`
          : "حدّد مدة صحيحة من أسبوع إلى 52 أسبوعًا؛ لا يوجد موعد مقترح صالح."}
      </p>
      <button
        type="submit"
        disabled={saving || form.draft.uncertain}
        className="w-full rounded-xl bg-brand-orange py-2.5 text-xs font-black text-white hover:bg-amber-600 disabled:opacity-50"
      >
        {saving ? "جارٍ الحفظ والرفع…" : "احفظ الشدّة والصور"}
      </button>
    </form>
  );
}

export function OrthoComparison({
  photosVisible,
  ...props
}: {
  patientId: number;
  orthoCaseId: number;
  photosVisible?: boolean;
}) {
  if (photosVisible === false) {
    return (
      <p role="status" className="text-xs text-slate-600">
        صور الجلسات محجوبة حسب صلاحياتك. لا يمكن تحديد وجود الصور أو مقارنة مراحلها من هذا العرض.
      </p>
    );
  }
  return <OrthoComparisonContent {...props} />;
}

function OrthoComparisonContent({ patientId, orthoCaseId }: { patientId: number; orthoCaseId: number }) {
  const [photos, setPhotos] = useState<StagePhoto[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/patients/${patientId}/documents`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error("تعذّر التحميل.");
      const documents = (payload.documents ?? []) as {
        id: number;
        isImage: boolean;
        orthoCaseId: number | null;
        photoStage: string | null;
        photoView: string | null;
        takenOn: string | null;
        uploadedAt: string;
      }[];
      setPhotos(
        documents
          .filter((document) => document.orthoCaseId === orthoCaseId && document.isImage)
          .map((document) => ({
            id: document.id,
            stage: (document.photoStage ?? "progress") as PhotoStage,
            view: (document.photoView ?? null) as PhotoView | null,
            takenOn: document.takenOn,
            uploadedAt: document.uploadedAt,
          })),
      );
    } catch {
      setPhotos([]);
    } finally {
      setLoading(false);
    }
  }, [patientId, orthoCaseId]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns = useMemo(() => buildComparison(photos), [photos]);
  const withPhotos = columns.filter((column) => column.count > 0);

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h4 className="flex items-center gap-1.5 text-xs font-black text-navy-900">
          التوثيق الفوتوغرافي ومقارنة المراحل (Before / Progress / After)
        </h4>
        <span className="text-[10px] font-bold text-slate-500 tabular-nums">{photos.length} صورة مسجلة</span>
      </div>

      {loading ? (
        <p className="text-xs text-slate-400">جارٍ التحميل…</p>
      ) : withPhotos.length < 2 ? (
        <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-3 text-center text-xs text-slate-500">
          التقط صورًا في مراحل التقويم المختلفة (ما قبل العلاج، أثناء الشدّات، وبعد العلاج) لتفعيل المقارنة التطورية الفورية.
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {withPhotos.map((column) => (
            <div key={column.stage} className="rounded-xl border border-slate-100 bg-slate-50 p-2 text-center">
              <p className="mb-1 text-[11px] font-bold text-slate-700">{column.label}</p>
              {column.featured ? (
                <a href={`/api/documents/${column.featured.id}`} rel="noopener">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`/api/documents/${column.featured.id}`}
                    alt={column.label}
                    referrerPolicy="no-referrer"
                    className="aspect-square w-full rounded-xl bg-slate-900 object-cover"
                  />
                </a>
              ) : (
                <div className="aspect-square w-full rounded-xl bg-slate-200" />
              )}
              <p className="mt-1 text-[10px] text-slate-500 tabular-nums">{column.count} صورة</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
