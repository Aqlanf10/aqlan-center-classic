import { NextResponse } from "next/server";
import { canonicalPrescriptionsPost } from "@/lib/canonical-clinical-remaining";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { getClinicalVisit, getPatient, findUserByUsername, savePrescription } from "@/lib/db";
import { canAccessPatient } from "@/lib/patient-access";
import { requireSession } from "@/lib/session";
import { checkPrescriptionDraft } from "@/lib/prescription";
import { evaluatePrescriptionSafety } from "@/lib/medication-safety";
import { clinicalCapabilityOf } from "@/lib/clinical-identity";
import {
  buildSafetyAcknowledgementToken,
  verifySafetyAcknowledgementToken,
} from "@/lib/prescription-safety-ack";
import { hasLiveCapability } from "@/lib/staff-access-server";

export const dynamic = "force-dynamic";

/**
 * إصدار وصفة كوثيقة محفوظة. (من مستودع الوكيل الآخر.)
 *
 * الوصفة وثيقةٌ لا شاشة: يحملها المريض إلى صيدليٍّ يصرف بها دواءً، ويرجع إليها
 * الطبيب بعد شهرٍ ليعرف بماذا عالج. فما يُطبع منها يجب أن يكون محفوظًا كما طُبع،
 * منسوبًا إلى من أصدره، وبتاريخه.
 *
 * حرس الباب (P0.8):
 * - **هوية سريرية لا إدارية**: الطبيب بجلسته، والمدير لا يُعد «طبيبًا» لمجرد
 *   أنه مدير — لا يصدر وصفة إلا إن كان له ارتباطٌ سريري صريح (حساب مستخدم
 *   مرتبط بجهة طبيب). هوية المُصدر تُقرأ من الخادم لا من العميل.
 * - **الزيارة تخص المريض نفسه**: visitId إن أُرسل يُحلّ ويُطابق patientId —
 *   فلا تُربط وصفة مريضٍ بزيارة مريضٍ آخر.
 * - **فحص السلامة الدوائي على الخادم**: القيود الحرجية (حساسية بنسلين مع
 *   بنسلينات مثلًا) تمنع الحفظ — لا يكفي أن تكون الواجهة أظهرت التحذير.
 * - **التحذيرات غير الحرجة تُقرّ لا تُمرّر** (مراجعة الجولة الثانية): الخادم
 *   يردّ عرضًا (requiresAcknowledgement) بلا حفظ، مع رمز إقرارٍ محسوب فوق
 *   المحتوى الكانوني الدقيق للوصفة؛ ولا تُحفظ إلا بإعادة الإرسال بالرمز نفسه
 *   — فلو غيّر الطبيب دواءً بعد الإقرار بطل الرمز وأُعيد العرض. الخادم هو
 *   المرجع، لا فحص الواجهة عندها.
 * - **الإقرار مربوط بالتحذيرات التي شاهدها الطبيب** (مراجعة الجولة الثالثة —
 *   المانع الأخير): رمز الإقرار يُوقّع فوق المستخدم + الوصفة الكانونية +
 *   **بصمة التحذيرات المعروضة** (SHA-256 كانونية مرتّبة) + صلاحية عشر
 *   دقائق. وعند الإقرار يُعاد تحميل الملف وإعادة تقييم السلامة من جديد:
 *   فإن تحوّل شيء إلى حرج ⇒ منعٌ كامل؛ وإن تغيّرت التحذيرات غير الحرجة
 *   (إضافة/حذف/تغيّر خطورة أو قاعدة) ⇒ لا حفظ، وتُعرض التحذيرات الجديدة
 *   برمزٍ جديد ليقرّها الطبيب صراحةً — فلا يُحفظ وصفةً عليها تحذيراتٌ لم
 *   يرها. وانتهاء الصلاحية (١٠ دقائق) يُسقط الرمز أيضًا.
 */
export async function POST(request: Request) {
  const canonical = await canonicalPrescriptionsPost(request);
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (!(await hasLiveCapability(session, "clinical.prescriptions.create"))) {
    return NextResponse.json({ message: "لا تملك صلاحية إصدار الوصفات الطبية." }, { status: 403 });
  }

  /* التفويض السريري: طبيب، أو مدير له هوية سريرية صريحة (جهة طبيب مرتبطة). */
  const user = await findUserByUsername(session.username).catch(() => null);
  if (!user || !user.isActive) {
    return NextResponse.json({ message: "الحساب غير نشط." }, { status: 403 });
  }
  /* الفحص المركزي الموحّد للقدرة السريرية (lib/clinical-identity.ts) —
     نفس الفحص الذي تحرس به أدوات AI السريرية وإبطال الوصفات. */
  const capability = clinicalCapabilityOf({ role: session.role, doctorPartyId: user.partyId });
  if (!capability.ok) {
    return NextResponse.json({ message: capability.reason }, { status: 403 });
  }
  const doctorPartyId = capability.partyId;

  let body: Record<string, unknown>;
  try { body = (await readJsonBody<Record<string, unknown>>(request, JSON_BODY_LIMIT_BYTES)); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  const patientId = Number(body.patientId);
  const rawVisit = Number(body.visitId);
  const visitId = Number.isInteger(rawVisit) && rawVisit > 0 ? rawVisit : null;
  const acknowledgedSafetyToken =
    typeof body.acknowledgedSafetyToken === "string" && body.acknowledgedSafetyToken.length > 0
      ? body.acknowledgedSafetyToken
      : null;
  const draft = checkPrescriptionDraft({
    patientId,
    visitId,
    diagnosis: body.diagnosis,
    notes: body.notes,
    instructionsLang: body.instructionsLang,
    items: body.items,
  });
  if (!draft.ok) {
    return NextResponse.json({ message: draft.message }, { status: 400 });
  }

  if (!(await canAccessPatient(session, draft.value.patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك بإصدار وصفة لهذا المريض." }, { status: 403 });
  }

  /* الزيارة إن ذُكرت يجب أن تكون زيارة هذا المريض نفسه — لا زيارة مريض آخر. */
  if (draft.value.visitId != null) {
    const visit = await getClinicalVisit(draft.value.visitId).catch(() => null);
    if (!visit) {
      return NextResponse.json({ message: "الزيارة المذكورة غير موجودة." }, { status: 400 });
    }
    if (visit.patientId !== draft.value.patientId) {
      return NextResponse.json(
        { message: "الزيارة المذكورة تخص مريضًا آخر — لا تُربط وصفة مريض بزيارة غيره." },
        { status: 400 },
      );
    }
  }

  /* فحص السلامة الدوائي على الخادم: التنبيهات الطبية المسجلة تُقرأ من الملف
     لا من العميل، والتعارض الحرج يمنع الحفظ حتى يفصل الطبيب (بتحديث الملف
     أو بوصفةٍ بديلة). والتحذيرات غير الحرجة لا تُحفظ وتُنسى: تُعرض، ويُقرّها
     الطبيب صراحةً، وربطُ الإقرار بالوصفة نفسها **وبالتحذيرات التي رآها**
     برمزٍ خادمي قصير العمر (Blocker B ثم الجولة الثالثة). */
  const patient = await getPatient(draft.value.patientId).catch(() => null);
  if (patient) {
    /* دائمًا يُعاد التقييم من الملف الحالي وقت كل طلب — لا حالة عميل. */
    const alerts = evaluatePrescriptionSafety(
      draft.value.items.map((item) => ({ name: item.name, dose: item.dose })),
      patient.medicalAlert,
    );
    const critical = alerts.filter((alert) => alert.severity === "critical");
    if (critical.length > 0) {
      return NextResponse.json(
        {
          message: "تعارض دوائي حرج مع التنبيهات الطبية المسجلة في ملف المريض — لا تُحفظ الوصفة ولا تُطبَع رسمية.",
          safetyAlerts: critical,
          blockReason: "critical_medication_safety",
        },
        { status: 409 },
      );
    }
    const warnings = alerts.filter((alert) => alert.severity !== "critical");
    /* الرمز المُرسل يُتحقق منه حتى لو خلت التحذيرات الحالية (حُذفت كلها من
     * الملف بعد العرض): بصمة ما أقرّه الطبيب لم تعد هي الحالة الحالية. */
    if (warnings.length > 0 || acknowledgedSafetyToken) {
      /* عرض المعاينة أولاً — لا حفظ: يُعاد رمز إقرارٍ خادمي موقَّع فوق
       * المستخدم + المحتوى الكانوني الدقيق للوصفة + بصمة هذه التحذيرات
       * بعينها + صلاحية عشر دقائق (TTL). */
      if (!acknowledgedSafetyToken) {
        return NextResponse.json(
          {
            requiresAcknowledgement: true,
            safetyWarnings: warnings,
            acknowledgementToken: buildSafetyAcknowledgementToken({
              username: session.username,
              draft: draft.value,
              warnings,
            }),
          },
          { status: 200 },
        );
      }
      /* إقرارٌ مُرسل: أعاد الخادم أعلاه تحميل الملف وتقييم السلامة من جديد،
       * ثم يتحقق أن الرمز — بتوقيعه وهويته وصلاحيته وبصمة تحذيراته —
       * مطابقٌ للوصفة الحالية **وللتحذيرات الحالية** حرفيًا. */
      const verdict = verifySafetyAcknowledgementToken(acknowledgedSafetyToken, {
        username: session.username,
        draft: draft.value,
        warnings,
      });
      if (!verdict.ok) {
        /* تغيّرت التحذيرات غير الحرجة وبقيت غير حرجة: لا حفظ — تُعرض
         * التحذيرات الجديدة برمزٍ جديد ليقرّها الطبيب (أقرّ القديمة،
         * لا الجديدة). هذا سيناريو المراجعة حرفيًا: تغيّر medicalAlert
         * بين المعاينة والإقرار. */
        if (verdict.failure === "warning_fingerprint_changed" && warnings.length > 0) {
          return NextResponse.json(
            {
              requiresAcknowledgement: true,
              ackRejected: true,
              ackReason: "warning_fingerprint_changed",
              message:
                "تحذيرات السلامة تغيّرت منذ عرضها عليك (تحديثٌ في ملف المريض) — راجع التحذيرات الحالية أدناه وأقرّها من جديد قبل الحفظ.",
              safetyWarnings: warnings,
              acknowledgementToken: buildSafetyAcknowledgementToken({
                username: session.username,
                draft: draft.value,
                warnings,
              }),
            },
            { status: 200 },
          );
        }
        const message =
          verdict.failure === "expired"
            ? "انتهت صلاحية إقرار التحذيرات (١٠ دقائق) — أعد الحفظ من جديد لتُعرض التحذيرات الحالية ثم أقرّها."
            : verdict.failure === "warning_fingerprint_changed"
              ? "التحذيرات التي أقررتَها تغيّرت ولم يعد لتحذيراتٍ موجودة في الملف الحالي — لا يُحفظ بإقرارٍ قديم. أعد الحفظ من جديد."
              : "الوصفة التي تُقرّها ليست الوصفة المعروضة عند التحذيرات (تغيّرت الأدوية/البيانات أو الرمز لا يخصّك) — راجع التحذيرات وأقرّها من جديد.";
        return NextResponse.json(
          {
            message,
            ackRejected: true,
            ackReason: verdict.failure,
          },
          { status: 409 },
        );
      }
      /* الإقرار صالح ومطابق: تُحفظ الوصفة وتُعاد التحذيرات معها للاطلاع. */
      try {
        const record = await savePrescription(draft.value, session.username, doctorPartyId);
        return NextResponse.json(
          { id: record.id, createdAt: record.createdAt, safetyWarnings: warnings, acknowledged: true },
          { status: 201 },
        );
      } catch {
        return NextResponse.json({ message: "تعذّر حفظ الوصفة." }, { status: 500 });
      }
    }
  }

  try {
    const record = await savePrescription(draft.value, session.username, doctorPartyId);
    return NextResponse.json({ id: record.id, createdAt: record.createdAt }, { status: 201 });
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ الوصفة." }, { status: 500 });
  }
}
