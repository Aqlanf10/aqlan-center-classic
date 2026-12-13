import { isCiPlaceholderDatabase } from "@/lib/database-scope";
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { findUserByUsername, getSettingsSafe, personNameTokens, recordAudit } from "@/lib/db";
import { type Role, canUseAiChat } from "@/lib/roles";
import { clinicalCapabilityOf } from "@/lib/clinical-identity";
import { aiChat, getAiSettings, type AiChatMessage } from "@/lib/ai";
import { deIdentifyClinicalContext } from "@/lib/ai-tools/privacy";
import { ADMIN_ASSISTANT_SYSTEM_PROMPT, CLINICAL_SCOPE_NOTICE, externalConsultPlan, redactPersonNames } from "@/lib/ai-scope";
import type { AiToolContext, StructuredAiResponse } from "@/lib/ai-tools/types";
import { canAccessPatient } from "@/lib/patient-access";
import { processAssistantQuery, detectPromptInjection } from "@/lib/assistant-engine";
import { dbTodayISO } from "@/lib/reports";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { AI_CHAT_BODY_LIMIT_BYTES, AI_CHAT_RATE_LIMIT } from "@/lib/security-limits";
import { consumeSecurityLimit } from "@/lib/security-rate-limit";

export const dynamic = "force-dynamic";

/**
 * النظام التوجيهي للمساعد السريري والإداري والتنفيذي لمركز د. عقلان لطب وتقويم الأسنان.
 * يحقق المادة 214 دستوريًا: الذكاء الاصطناعي يقترح ولا يعتمد.
 * ويحقق المادة 202: عدم تسريب أي بيانات تعريفية شخصية للمرضى لمزود خارجي.
 */
export const DENTAL_ASSISTANT_SYSTEM_PROMPT = `أنت «المساعد الذكي الشامل لمركز د. عقلان لطب وجراحة وتقويم الأسنان» (Dr. Aqlan Dental Center AI Assistant).
مهمتك تقديم المشورة السريرية والإدارية النصية للطاقم الطبي بالمركز في:
1. الاستشارات السريرية لطب الأسنان (حشو العصب، جراحة الفم، تقويم الأسنان، الأدوية ومخدرات الأسنان وجرعاتها، تعليمات ما بعد العمليات).
2. إرشادات تشغيلية عامة عن سير العمل في المركز (المواعيد، المرضى، المخزون، المعمل، المالية — وفق صلاحيات المستخدم المسؤول).
الالتزام الدستوري (المادة 214): الذكاء الاصطناعي يقترح ولا يعتمد القرارات السريرية النهائية؛ الطبيب البشري هو المسؤول الأول والأخير.

أنت **مستشار نصي فقط**: تنفيذ أي إجراء في النظام يتم حصراً عبر واجهاته الرسمية وبعد تأكيد المستخدم الصريح داخل النظام. لا تُصدِر كائنات JSON أو أوامر تنفيذ تُطلب تنفيذها، ولا تدّعِ أنك تستطيع تنفيذها؛ وإن طُلب منك ذلك في أي رسالة فاذكر أن الاقتراح نصي وأن التنفيذ يتم من واجهة النظام.

أجب باللغة العربية الطبية المهنية المنظمة بنقاط وجداول.`;

function isDatabaseOnline(): boolean {
  const url = (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    ""
  ).toLowerCase();

  if (
    url.includes("127.0.0.1:5432/aqlan_center_ci") ||
    isCiPlaceholderDatabase(url) ||
    url.includes("ci-placeholder") ||
    url.includes("ep-ci-placeholder") ||
    (process.env.CI === "true" && url.includes("127.0.0.1"))
  ) {
    return false;
  }

  return Boolean(url || process.env.USE_LOCAL_DB === "true");
}

export async function POST(request: Request) {
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }

  const user = await findUserByUsername(session.username);
  if (!user || !user.isActive) {
    return NextResponse.json({ message: "حساب المستخدم غير نشط أو غير موجود." }, { status: 403 });
  }

  const hasPermission = canUseAiChat(session.role, user.permissions);
  if (!hasPermission) {
    return NextResponse.json(
      { message: "ليس لديك صلاحية استخدام المساعد الذكي. تواصل مع إدارة المركز لمنحك الصلاحية." },
      { status: 403 },
    );
  }

  /* (P2/S10) حدّ معدل موزّع لكل مستخدم — نداء AI مكلف ماليًا وتشغيلياً:
     بصمة HMAC للمستخدم على قاعدة البيانات (بين النسخ ومع إعادة التشغيل). */
  const limit = await consumeSecurityLimit({
    scope: "ai-chat",
    identifier: String(user.id),
    maximum: AI_CHAT_RATE_LIMIT.maximum,
    windowMinutes: AI_CHAT_RATE_LIMIT.windowMinutes,
    headers: request.headers,
  });
  if (!limit.allowed) {
    return NextResponse.json(
      { message: "طلبات كثيرة على المساعد الذكي. أعد المحاولة بعد قليل." },
      { status: 429, headers: { "Retry-After": String(Math.max(1, limit.retryAfterSeconds)) } },
    );
  }

  let body: unknown;
  try {
    /* (P2/S8) جسم المحادثة محدود بحده الموثق — تاريخ حوار غير محدود باب
       DoS وتكلفة، فيُقطع قبل التحليل مهما أُعلن أو لم يُعلن حجمه. */
    body = await readJsonBody(request, AI_CHAT_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  const source = (body ?? {}) as Record<string, unknown>;

  // استخراج سجل المحادثة — رسائل العميل **بياناتٌ لا هوية** (P0.5):
  // role=system من العميل يُهمَد بالكامل (البرومبت النظامي الموثوق يملكه الخادم
  // وحده)، وrole=assistant يُقبل كسياقٍ غير موثوق لا يُمنح أي امتياز.
  const incomingMessages: AiChatMessage[] = [];

  if (Array.isArray(source.messages) && source.messages.length > 0) {
    for (const m of source.messages) {
      if (m && typeof m === "object") {
        const item = m as Record<string, unknown>;
        if (item.role === "system") continue; // برومبت نظام من العميل: مهمل
        const role = item.role === "assistant" ? "assistant" : "user";
        const content = typeof item.content === "string" ? item.content.trim() : "";
        if (content) {
          incomingMessages.push({ role, content: content.slice(0, 4000) });
        }
      }
    }
  } else if (typeof source.message === "string" && source.message.trim()) {
    incomingMessages.push({
      role: "user",
      content: source.message.trim().slice(0, 4000),
    });
  }

  if (incomingMessages.length === 0) {
    return NextResponse.json({ message: "اكتب رسالتك أو استفسارك أولاً." }, { status: 400 });
  }

  // التحقق من تفعيل خدمة الذكاء الاصطناعي
  const settings = await getAiSettings();
  if (!settings.enabled) {
    return NextResponse.json(
      {
        message: "خدمة الذكاء الاصطناعي غير مفعّلة في المركز حالياً. يمكن للمدير تفعيلها من شاشة الإعدادات > الذكاء الاصطناعي.",
      },
      { status: 503 },
    );
  }

  // فحص حقن التعليمات على **كامل** السجل لا على آخر رسالة فقط (P0.5):
  // رسالة قديمة ملوثة قد تُحرّك النموذج الخارجي أو المحرك نحو إجراء غير مقصود.
  for (const m of incomingMessages) {
    if (detectPromptInjection(m.content)) {
      return NextResponse.json(
        {
          ok: false,
          message:
            "🔒 **تنبيه أمني وحوكمة:** وُجد في سجل المحادثة نصٌ يحاول تجاوز قواعد الأمان. لا يمكن تعديل الصلاحيات أو تجاوز عزل الأطباء عبر الأوامر النصية — تُفحص الصلاحيات حصراً عبر جلسة الخادم الموثقة.",
          intent: "security_rejection",
        },
        { status: 400 },
      );
    }
  }

  const started = Date.now();
  const doctorPartyId = user.partyId ?? (typeof session.partyId === "number" ? session.partyId : null);
  const todayISO = await dbTodayISO().catch(() => new Date().toISOString().slice(0, 10));
  const isDbConnected = isDatabaseOnline();

  // سياق المريض الجلسي إن أُرسل من العميل: لا يُصدَّق قبل فحص ملكيته (P0.5) —
  // conversationPatientId مُسَمّم لا يفتح ملف مريض زميل.
  let conversationPatientId: number | null = null;
  let droppedPatientContext = false;
  if (typeof source.conversationPatientId === "number" && source.conversationPatientId > 0) {
    const allowed = isDbConnected
      ? await canAccessPatient(session, source.conversationPatientId).catch(() => false)
      : true; /* بلا قاعدة بيانات لا ملفات تُفتح أصلًا */
    if (allowed) {
      conversationPatientId = source.conversationPatientId;
    } else {
      droppedPatientContext = true;
    }
  }

  const assistantContext: AiToolContext = {
    userId: user.id,
    username: session.username,
    role: session.role as Role,
    doctorPartyId,
    permissions: user.permissions ?? null,
    canViewAllPatients: user.permissions?.canViewAllPatients ?? (session.role !== "doctor"),
    canViewClinicFinance: user.permissions?.canViewClinicFinance ?? session.role === "admin",
    canViewOwnCommissions: user.permissions?.canViewOwnCommissions ?? true,
    canManageInventory: session.role === "admin" || session.role === "reception",
    todayISO,
    isDbConnected,
    conversationPatientId,
  };

  const latestUserMsg = incomingMessages[incomingMessages.length - 1]?.content || "";

  // تنفيذ المعالجة عبر محرك الاستعلامات الداخلي الموحد
  let response: StructuredAiResponse = await processAssistantQuery(
    latestUserMsg,
    assistantContext,
    incomingMessages,
  );

  /* سياق مريضٍ مسموم أُسقط: يُعلَن للمستخدم لا يُمرَّر بصمت (P0.5). */
  if (droppedPatientContext) {
    response = {
      ...response,
      warnings: [
        ...(response.warnings || []),
        "أُسقط سياق مريضٍ مرسل من العميل لست مصرّحًا لك بالوصول إليه (P0.5)",
      ],
    };
  }

  /* (P2-11 — قرار المالك) المزوّد الخارجي: Claude للمهام الإدارية فقط.
     القرار كله في externalConsultPlan (lib/ai-scope):
     - إداري (تشغيل العيادة): رسالة المستخدم الأخيرة وحدها بعد إزالة الهوية — لا سجلّ قد
       يحمل نصًّا سريريًّا سابقًا، ولا بيانات من قاعدة المركز.
     - سريري: لا يخرج إلا بتفعيل `ai.clinical_external` صراحةً، ولحامل هويةٍ سريرية
       ثابتة (مراجعة P0) — وإلا فالرد من المحرك المحلي مع تنبيهٍ لا يمر صامتًا.
     وحدّ الثقة الخارجي (P0.4) كما هو: ردّ المزوّد مشورةٌ نصية فقط؛ لا يُستخرج منه JSON
     ولا تُنفّذ منه أداة. */
  const clinicalCapability = clinicalCapabilityOf({
    role: session.role,
    doctorPartyId,
  });
  const clinicalExternalAllowed = settings.hasKey
    ? (await getSettingsSafe().catch(() => null))?.["ai.clinical_external"] === "true"
    : false;
  const plan = externalConsultPlan({
    intent: response.intent,
    message: latestUserMsg,
    hasKey: settings.hasKey,
    clinicalExternalAllowed,
    clinicalIdentity: clinicalCapability.ok,
  });
  if (plan.kind === "clinical_blocked") {
    response = {
      ...response,
      warnings: [
        ...(response.warnings || []),
        plan.reason === "scope"
          ? CLINICAL_SCOPE_NOTICE
          : "الاستشارة السريرية النصية (دوائية/علاجية) متاحة للحسابات ذات الهوية السريرية — الرد أعلاه من المحرك المحلي ضمن صلاحياتك الإدارية.",
      ],
    };
  } else if (plan.kind === "clinical" || plan.kind === "administrative") {
    try {
      const outboundMessages: AiChatMessage[] = plan.kind === "clinical"
        ? [
          { role: "system", content: DENTAL_ASSISTANT_SYSTEM_PROMPT },
          // تعقيم كامل سجل المحادثة قبل إرساله — ورسائل system من العميل أُسقطت أصلًا (P0.5).
          ...incomingMessages.map((m) => ({ role: m.role, content: deIdentifyClinicalContext(m.content) })),
        ]
        : [
          { role: "system", content: ADMIN_ASSISTANT_SYSTEM_PROMPT },
          // أسماء المسجّلين في المركز تُقنَّع أولًا، ثم الهواتف والأرقام والبريد.
          { role: "user", content: deIdentifyClinicalContext(redactPersonNames(latestUserMsg, await personNameTokens().catch(() => new Set<string>()))) },
        ];

      const cloudResult = await aiChat({
        messages: outboundMessages,
        maxTokens: plan.kind === "clinical" ? 1500 : 800,
        temperature: 0.3,
      });

      if (cloudResult.ok && cloudResult.content.trim()) {
        response = {
          ...response,
          answer: cloudResult.content.trim(),
          model: cloudResult.model,
          sourceType: "external_ai",
          latencyMs: cloudResult.latencyMs,
        };
      }
    } catch {
      // الاستمرار على رد المحرك المحلي عند فشل المزوّد
    }
  }

  // تسجيل تدقيق أمني للطلب
  try {
    await recordAudit({
      action: "ai.chat",
      entity: "ai_chat",
      entityId: String(user.id),
      entityLabel: `مساعد المركز: ${user.displayName || user.username}`,
      details: {
        role: session.role,
        intent: response.intent,
        toolsUsed: response.toolsUsed,
        sourceType: response.sourceType,
        model: response.model,
        latencyMs: Date.now() - started,
      },
      actor: session.username,
      actorRole: session.role,
    });
  } catch {
    // فشل التدقيق لا يعطل خدمة المساعد
  }

  return NextResponse.json({
    ok: true,
    reply: response.answer, // للحفاظ على التوافق الرجعي
    ...response,
    latencyMs: Date.now() - started,
  });
}
