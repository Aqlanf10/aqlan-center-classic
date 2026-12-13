import { NextResponse } from "next/server";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { getSettings, readStoredSettings, saveSettingsAudited } from "@/lib/db";
import { ALL_SETTING_KEYS, SETTING_DEFAULTS, withDefaults, type SettingKey } from "@/lib/settings";
import { settingDefinition } from "@/lib/settings-definitions";
import { CATEGORY_PERMISSION, denialMessage } from "@/lib/settings-permissions";
import { validateSettingSet, validateTypedSetting } from "@/lib/settings-validate";
import { requireSession } from "@/lib/session";
import { canManageLiveSettingCategory, hasLiveCapability } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { readCanonicalSettings, CanonicalSettingsRefusal, parseCanonicalSettingsUpdate, parseCanonicalSettingsReset, commandCanonicalSettingsWrite } from "@/lib/canonical-settings";
import { staffAdmissionRefusal } from "@/lib/staff-capability-editor";
import type { VerifiedDurableSession } from "@/lib/staff-durable-session";
const NO_STORE = { "Cache-Control": "private, no-store" } as const;

function canonicalFailure(error: unknown, fallback: string) {
  if (error instanceof CanonicalSettingsRefusal) {
    return NextResponse.json({
      code: error.code, message: error.message,
      ...(error.key === undefined ? {} : { key: error.key }),
      ...(error.currentUpdatedAt === undefined ? {} : { currentUpdatedAt: error.currentUpdatedAt }),
    }, { status: error.status, headers: NO_STORE });
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

async function canonicalWrite(request: Request, handle: VerifiedDurableSession, mode: "update" | "reset") {
  let body: unknown;
  try { body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES); } catch (error) {
    const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }
  try {
    const write = mode === "update" ? parseCanonicalSettingsUpdate(body) : parseCanonicalSettingsReset(body);
    return NextResponse.json(await commandCanonicalSettingsWrite(handle, write), { headers: NO_STORE });
  } catch (error) {
    return canonicalFailure(error, mode === "update" ? "تعذّر حفظ الإعدادات. أعد المحاولة." : "تعذّرت الإعادة إلى الافتراضي.");
  }
}


export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

/**
 * حمولة القراءة: القيم الآمنة، وطوابعُها، وحالات الأسرار — من لقطةٍ واحدة.
 *
 * تُستعمل في القراءة **وفي الاستجابة لكل كتابةٍ ناجحة**: من يشترط `__versions` في
 * الطلب عليه أن يعيدها في الجواب، وإلا بقي المتصفّح على طابعٍ صار قديمًا بفعل
 * حفظه هو، فارتدّ حفظُه التالي بـ409 على تغييرٍ أحدثه بنفسه. وهذا ما كسر شاشة
 * «نسب إهلاك المواد» فعلًا.
 */
async function settingsSnapshot(extra: Record<string, unknown> = {}) {
  const stored = await readStoredSettings();
  const values = withDefaults(Object.fromEntries([...stored].map(([key, row]) => [key, row.value])));
  const safe: Record<string, string> = {};
  const versions: Record<string, string | null> = {};
  const secrets: Record<string, boolean> = {};
  for (const key of ALL_SETTING_KEYS) {
    versions[key] = stored.get(key)?.updatedAt ?? null;
    if (settingDefinition(key)?.sensitivity === "secret") {
      secrets[key] = (stored.get(key)?.value ?? "").trim() !== "";
      continue;
    }
    safe[key] = values[key];
  }
  return NextResponse.json({ ...safe, __versions: versions, __secrets: secrets, ...extra });
}

/**
 * القراءة: القيم المحسومة ومعها طوابعُ ما هو مخزَّن.
 *
 * الطوابع لازمةٌ للحماية من الكتابة الضائعة: من لا يعرف ما رآه لا يستطيع أن يُثبت
 * أنه لم يمحُ عمل غيره. والسرّ لا تُعاد قيمته أبدًا — تُعاد حالته وحدها.
 */
export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") {
    try { return NextResponse.json(await readCanonicalSettings(selected.handle), { headers: NO_STORE }); }
    catch (error) { return canonicalFailure(error, "تعذّر تحميل الإعدادات."); }
  }

  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "settings.view"))) {
    return NextResponse.json({ message: "عرض الإعدادات غير مسموح ضمن صلاحياتك الحالية." }, { status: 403 });
  }
  try {
    return await settingsSnapshot();
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل الإعدادات." }, { status: 500 });
  }
}

/**
 * التعديل: صلاحيةٌ لكل فئة، وتحقّقٌ مقيَّد بالنوع، وحراسةٌ من الكتابة الضائعة.
 *
 * الصلاحية بالفئة لا بالدور وحده: الاستقبال التي تُصحّح اسم المركز لا تُغيّر سعر
 * الصرف. والمقفل (ثابت نظام) يُرفض حتى للمدير — انظر docs/SYSTEM_INVARIANTS.md.
 */
export async function PATCH(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") return canonicalWrite(request, selected.handle, "update");

  const session = await requireSession();
  if (!session) return denied();

  let body: unknown;
  try { body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES); } catch (error) {
    const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  const expectedRaw = (source.__versions ?? null) as Record<string, unknown> | null;
  const reason = typeof source.__reason === "string" ? source.__reason : null;

  const values: Record<string, string> = {};
  if (Object.keys(source).some((key) => !key.startsWith("__") && !settingDefinition(key))) {
    return NextResponse.json({ message: "مفتاح إعداد غير معروف." }, { status: 400 });
  }
  for (const key of ALL_SETTING_KEYS) {
    const raw = source[key];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      return NextResponse.json({ message: "قيمة غير صالحة.", key }, { status: 400 });
    }
    const definition = settingDefinition(key);
    if (!definition) return NextResponse.json({ message: "مفتاح غير معروف.", key }, { status: 400 });
    if (!(await canManageLiveSettingCategory(session, CATEGORY_PERMISSION[definition.category]))) {
      return NextResponse.json({ message: denialMessage(definition.category), key }, { status: 403 });
    }
    const problem = validateTypedSetting(key, raw);
    if (problem) return NextResponse.json({ message: problem, key }, { status: 400 });
    values[key] = raw.trim();
  }

  if (Object.keys(values).length === 0) {
    return NextResponse.json({ message: "لا يوجد ما يُحفظ." }, { status: 400 });
  }
  if (!expectedRaw || typeof expectedRaw !== "object" || Array.isArray(expectedRaw)
    || Object.keys(values).some((key) => !(key in expectedRaw))) {
    return NextResponse.json({ message: "حدّث الصفحة قبل الحفظ؛ نسخة الإعداد مفقودة." }, { status: 409 });
  }
  if (Object.keys(values).some((key) => settingDefinition(key)?.requiresReason) && !(reason ?? "").trim()) {
    return NextResponse.json({ message: "سبب التغيير مطلوب لهذا الإعداد." }, { status: 400 });
  }

  try {
    const current = await getSettings();
    const crossProblem = validateSettingSet(values, current);
    if (crossProblem) return NextResponse.json({ message: crossProblem }, { status: 400 });

    const expected: Record<string, string | null> | undefined = expectedRaw
      ? Object.fromEntries(Object.keys(values)
          .filter((key) => key in expectedRaw)
          .map((key) => [key, typeof expectedRaw[key] === "string" ? String(expectedRaw[key]) : null]))
      : undefined;

    const result = await saveSettingsAudited({
      values, expected, reason,
      actor: session.username, actorRole: session.role,
    });
    if (!result.ok && "problem" in result) {
      return NextResponse.json({ message: result.problem }, { status: 400 });
    }
    if (!result.ok) {
      return NextResponse.json({
        message: "غُيّر هذا الإعداد من جهازٍ آخر. حدّث الصفحة ثم أعد المحاولة.",
        key: result.conflict.key,
        currentUpdatedAt: result.conflict.currentUpdatedAt,
      }, { status: 409 });
    }
    return await settingsSnapshot({ __changed: result.changed });
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ الإعدادات. أعد المحاولة." }, { status: 500 });
  }
}

/**
 * إعادة إلى الافتراضي — كتابةٌ جديدة مدقَّقة لا محوٌ للتاريخ.
 *
 * والتراجع (rollback) هو هذا المسار نفسه بقيمةٍ قديمة: حدثٌ جديد يُضاف، ولا يُعاد
 * كتابة صفِّ تدقيقٍ سابق ولا يُحذف. لذلك لا مسار خاصًّا له.
 *
 * إعادة الضبط تشارك PATCH حارس التزامن: من رأى نسخةً قديمة لا يمحو تعديلًا أحدث
 * بمجرد ضغط «إعادة الافتراضي».
 */
export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") return canonicalWrite(request, selected.handle, "reset");

  const session = await requireSession();
  if (!session) return denied();

  let body: unknown;
  try { body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES); } catch (error) {
    const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;
  if (source.action !== "reset") {
    return NextResponse.json({ message: "إجراء غير معروف." }, { status: 400 });
  }
  const keys = Array.isArray(source.keys) ? source.keys.filter((k): k is string => typeof k === "string") : [];
  if (keys.length === 0) return NextResponse.json({ message: "حدّد المفاتيح." }, { status: 400 });

  const values: Record<string, string> = {};
  for (const key of keys) {
    const definition = settingDefinition(key);
    if (!definition) return NextResponse.json({ message: "مفتاح غير معروف.", key }, { status: 400 });
    if (!(await canManageLiveSettingCategory(session, CATEGORY_PERMISSION[definition.category]))) {
      return NextResponse.json({ message: denialMessage(definition.category), key }, { status: 403 });
    }
    if (definition.systemLocked) {
      return NextResponse.json({ message: `${definition.label}: ثابتُ نظام.`, key }, { status: 403 });
    }
    values[key] = SETTING_DEFAULTS[key as SettingKey];
  }

  const rawVersions = source.__versions;
  if (!rawVersions || typeof rawVersions !== "object" || Array.isArray(rawVersions)
    || keys.some((key) => !(key in rawVersions))) {
    return NextResponse.json({ message: "حدّث الصفحة قبل الإعادة؛ نسخة الإعداد مفقودة." }, { status: 409 });
  }
  const reason = typeof source.reason === "string" ? source.reason : null;
  if (keys.some((key) => settingDefinition(key)?.requiresReason) && !(reason ?? "").trim()) {
    return NextResponse.json({ message: "سبب الإعادة مطلوب لهذا الإعداد." }, { status: 400 });
  }

  try {
    const crossProblem = validateSettingSet(values, await getSettings());
    if (crossProblem) return NextResponse.json({ message: crossProblem }, { status: 400 });
    const versions = rawVersions as Record<string, unknown>;
    const expected = Object.fromEntries(keys.map((key) => [
      key,
      typeof versions[key] === "string" ? String(versions[key]) : null,
    ]));
    const result = await saveSettingsAudited({
      values, expected, mode: "reset",
      reason,
      actor: session.username, actorRole: session.role,
    });
    if (!result.ok && "problem" in result) {
      return NextResponse.json({ message: result.problem }, { status: 400 });
    }
    if (!result.ok) {
      return NextResponse.json({
        message: "غُيّر هذا الإعداد من جهازٍ آخر. حدّث الصفحة ثم أعد المحاولة.",
        key: result.conflict.key,
        currentUpdatedAt: result.conflict.currentUpdatedAt,
      }, { status: 409 });
    }
    return await settingsSnapshot({ __changed: result.changed });
  } catch {
    return NextResponse.json({ message: "تعذّرت الإعادة إلى الافتراضي." }, { status: 500 });
  }
}
