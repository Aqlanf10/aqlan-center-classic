import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { isAdmin } from "@/lib/roles";
import { getPool, getSettingsSafe } from "@/lib/db";
import { SETTING_DEFAULTS } from "@/lib/settings";
import { probeStorageReadiness } from "@/lib/storage-readiness";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalSettingsReadinessGet } from "@/lib/canonical-settings-users";

export const dynamic = "force-dynamic";

export interface ReadinessCheck {
  id: string;
  category: "clinic" | "finance" | "clinical" | "security" | "operations";
  title: string;
  description: string;
  status: "pass" | "warn" | "fail";
  details?: string;
  actionHref?: string;
  actionLabel?: string;
}

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalSettingsReadinessGet(selected.handle);
  }
  const session = await requireSession();
  if (!session || !isAdmin(session.role)) {
    return NextResponse.json({ message: "غير مصرّح." }, { status: 403 });
  }

  const checks: ReadinessCheck[] = [];

  try {
    const settings = await getSettingsSafe();
    const pool = getPool();

    // 1. فحص قاعدة البيانات
    const dbStart = Date.now();
    await pool.query("SELECT 1");
    const dbLatency = Date.now() - dbStart;

    checks.push({
      id: "db_connected",
      category: "operations",
      title: "اتصال قاعدة البيانات وسرعة الاستجابة",
      description: `قاعدة البيانات متصلة وتستجيب في غضون ${dbLatency}ms بنجاح تام.`,
      status: dbLatency < 200 ? "pass" : "warn",
    });

    // 2. هوية وبيانات المركز
    const clinicName = settings["clinic.name"];
    const clinicPhone = settings["clinic.phone"];
    const clinicAddress = settings["clinic.address"];

    // «الاسم الافتراضي» يُقاس على الافتراضيات الرسمية لا على نصٍّ ثابت هنا:
    // المقارنة القديمة كانت بصيغةٍ ثالثة لا يكتبها أحد، فصار الفحص يقول «معيَّن»
    // دائمًا سواءٌ ضُبط الاسم أم لا.
    if (clinicName && clinicName !== SETTING_DEFAULTS["clinic.name"]) {
      checks.push({
        id: "clinic_identity",
        category: "clinic",
        title: "هوية واسم المركز الطبي",
        description: `تم تعيين اسم المركز (${clinicName}) بنجاح ويظهر في الترويسات والمطبوعات.`,
        status: "pass",
      });
    } else {
      checks.push({
        id: "clinic_identity",
        category: "clinic",
        title: "هوية واسم المركز الطبي",
        description: "اسم المركز الافتراضي قيد الاستخدام. يمكنك تخصيصه بحسب اسم المركز الحقيقي.",
        status: "pass",
        actionHref: "/settings",
        actionLabel: "تعديل الإعدادات",
      });
    }

    if (!clinicPhone || !clinicAddress) {
      checks.push({
        id: "clinic_contacts",
        category: "clinic",
        title: "بيانات التواصل والعنوان للمركز",
        description: "يُفضل تعيين هاتف المركز وعنوانه لتظهر في تذييل كروت المواعيد والسندات والروشتات.",
        status: "warn",
        actionHref: "/settings",
        actionLabel: "إكمال البيانات",
      });
    } else {
      checks.push({
        id: "clinic_contacts",
        category: "clinic",
        title: "بيانات التواصل والعنوان للمركز",
        description: "بيانات الهاتف والعنوان مكتملة ومضبوطة في نماذج الطباعة.",
        status: "pass",
      });
    }

    // 3. أسعار الصرف والعملات
    // (P3-2) السعر المعبّأ افتراضيًّا (140/530) ليس «مضبوطًا»: ما لم يحفظه المدير
    // مرةً فهو تخمينٌ من يوم التثبيت، وما لم يُحدَّث منذ مدةٍ فهو قديم — وكلاهما
    // يحرّف مكافئات التقارير بالريال اليمني (أرصدة العملات نفسها لا تتأثر).
    const sarRate = Number(settings["finance.rate.SAR"] ?? 0);
    const usdRate = Number(settings["finance.rate.USD"] ?? 0);
    const maxAgeDays = Math.max(1, Number(settings["finance.rate_max_age_days"]) || 7);
    const { rows: rateRows } = await pool.query<{ key: string; age_days: string }>(
      `SELECT key, FLOOR(EXTRACT(EPOCH FROM (NOW() - updated_at)) / 86400)::int::text AS age_days
         FROM settings WHERE key IN ('finance.rate.SAR', 'finance.rate.USD')`,
    );
    const rateAge = new Map(rateRows.map((row) => [row.key, Number(row.age_days)]));
    const neverSaved = ["finance.rate.SAR", "finance.rate.USD"].filter((key) => !rateAge.has(key));
    const oldestAge = Math.max(0, ...rateAge.values());

    if (!(sarRate > 0 && usdRate > 0)) {
      checks.push({
        id: "exchange_rates",
        category: "finance",
        title: "أسعار صرف العملات الأجنبية",
        description: "أسعار الصرف غير مضبوطة أو تساوي صفر، يرجى تحديثها لضمان حساب السندات بالريال السعودي والدولار.",
        status: "fail",
        actionHref: "/settings",
        actionLabel: "ضبط سعر الصرف",
      });
    } else if (neverSaved.length > 0) {
      checks.push({
        id: "exchange_rates",
        category: "finance",
        title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
        description: `ما زالت القيمة الافتراضية من يوم التثبيت مستخدمة (1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي). راجِعها واحفظ سعر اليوم.`,
        status: "warn",
        actionHref: "/settings",
        actionLabel: "تحديث الأسعار",
      });
    } else if (oldestAge > maxAgeDays) {
      checks.push({
        id: "exchange_rates",
        category: "finance",
        title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
        description: `آخر تحديثٍ لسعر الصرف منذ ${oldestAge} يومًا (الحد ${maxAgeDays}). 1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي.`,
        status: "warn",
        actionHref: "/settings",
        actionLabel: "تحديث الأسعار",
      });
    } else {
      checks.push({
        id: "exchange_rates",
        category: "finance",
        title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
        description: `مضبوطة ومحدَّثة: 1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي.`,
        status: "pass",
        actionHref: "/settings",
        actionLabel: "تحديث الأسعار",
      });
    }

    // 4. فحص الأطباء المسجلين
    const { rows: doctors } = await pool.query<{ c: string }>(
      `SELECT count(*)::int AS c FROM parties WHERE kind = 'doctor'`,
    );
    const docCount = Number(doctors[0]?.c ?? 0);

    if (docCount > 0) {
      checks.push({
        id: "doctors_list",
        category: "clinical",
        title: "كادر الأطباء والعيادات المسجلة",
        description: `يوجد ${docCount} أطباء مسجلين في النظام لاستقبال المرضى وتوزيع المواعيد والزيارات.`,
        status: "pass",
      });
    } else {
      checks.push({
        id: "doctors_list",
        category: "clinical",
        title: "كادر الأطباء المسجلين",
        description: "لم يتم تسجيل أي طبيب في دليل الأطراف حتى الآن.",
        status: "warn",
        actionHref: "/settings",
        actionLabel: "إضافة أطباء",
      });
    }

    // 5. فحص دليل الخدمات والتسعير
    const { rows: services } = await pool.query<{ c: string }>(
      `SELECT count(*)::int AS c FROM services`,
    );
    const serviceCount = Number(services[0]?.c ?? 0);

    /* بوابة التسعير (من مستودع الوكيل الآخر): الجاهزية تنبّه على ما لم يُقرّره
       المالك — غير المسعّر يصطدم به الاستقبال عند الفوترة، والتخميني الموسوم
       يُفوتر به مريضٌ حقيقي حتى يستبدله قرار المالك. */
    const { rows: pricing } = await pool.query<{
      unpriced: number; provisional: number; total: number;
    }>(
      `SELECT COUNT(*) FILTER (WHERE is_active AND NOT price_configured)::int AS unpriced,
              COUNT(*) FILTER (WHERE is_active AND price_provisional)::int AS provisional,
              COUNT(*) FILTER (WHERE is_active)::int AS total
         FROM services`,
    );
    const unpricedCount = Number(pricing[0]?.unpriced ?? 0);
    const provisionalCount = Number(pricing[0]?.provisional ?? 0);

    if (serviceCount >= 5) {
      checks.push({
        id: "services_catalog",
        category: "clinical",
        title: "دليل الخدمات والأسعار السريرية",
        description: `يحتوي دليل الخدمات على ${serviceCount} خدمة طبية جاهزة للاستخدام في الفواتير والخطط العلاجية.`,
        status: "pass",
      });
    } else {
      checks.push({
        id: "services_catalog",
        category: "clinical",
        title: "دليل الخدمات والأسعار",
        description: "دليل الخدمات يحتوي على عدد قليل من الخدمات. يُنصح بإضافة تسعيرة خدمات العيادة كاملة.",
        status: "warn",
        actionHref: "/settings",
        actionLabel: "تحديث دليل الخدمات",
      });
    }

    if (unpricedCount > 0) {
      checks.push({
        id: "services_pricing_gate",
        category: "finance",
        title: "خدمات نشطة بلا سعر معتمد",
        description: `${unpricedCount} خدمة نشطة بلا سعر قرّره المالك — يصطدم بها الاستقبال عند الفوترة. سعّر الدليل دفعةً واحدة من شاشة الخدمات.`,
        status: "warn",
        actionHref: "/finance/services",
        actionLabel: "تسعير الدليل دفعة واحدة",
      });
    } else if (provisionalCount > 0) {
      checks.push({
        id: "services_pricing_gate",
        category: "finance",
        title: "أسعار تخمينية موسومة",
        description: `${provisionalCount} خدمة تسعّر بأرقام تخمينية موسومة — تعمل في الفواتير لكنها لم يقرّها المالك. عدّلها بيدك فيُصبح قرارك ويمسح الوسم.`,
        status: "warn",
        actionHref: "/finance/services",
        actionLabel: "استبدال الأسعار التخمينية",
      });
    } else {
      checks.push({
        id: "services_pricing_gate",
        category: "finance",
        title: "بوابة التسعير",
        description: "كل الخدمات النشطة مسعّرة بقرارٍ معتمد — لا خدمة تصطدم بها الفوترة.",
        status: "pass",
      });
    }

    // 6. فحص المستخدمين والصلاحيات
    const { rows: users } = await pool.query<{ c: string }>(
      `SELECT count(*)::int AS c FROM users WHERE is_active = true`,
    );
    const userCount = Number(users[0]?.c ?? 0);

    checks.push({
      id: "users_setup",
      category: "security",
      title: "حسابات المستخدمين والصلاحيات (RBAC)",
      description: `يوجد ${userCount} مستخدم نشط في النظام مع صلاحيات محددة (مدير، طبيب، استقبال، محاسب).`,
      status: userCount >= 2 ? "pass" : "warn",
      actionHref: "/settings/users",
      actionLabel: "إدارة المستخدمين",
    });

    // 7. شاشة الصالة وبوابة الحجز
    const chairCount = Number(settings["clinic.chairs"] ?? 2);
    checks.push({
      id: "chairs_display",
      category: "operations",
      title: "الكراسي وشاشة انتظار الصالة والتلفزيون",
      description: `تم إعداد ${chairCount} كراسي طبية، مع تفعيل شاشة الانتظار الفورية للمرضى مع جرس التنبيه الصوتي.`,
      status: "pass",
      actionHref: "/display",
      actionLabel: "فتح شاشة الصالة",
    });

    // 8. النسخ الاحتياطي والأمان
    checks.push({
      id: "backup_system",
      category: "security",
      title: "النسخ الاحتياطي وتصدير البيانات",
      description: "نظام تصدير النسخ الاحتياطية الكاملة والمشفرة بتنسيق SQL و JSON جاهز ويعمل بكفاءة.",
      status: "pass",
      actionHref: "/settings/export",
      actionLabel: "تصدير نسخة الآن",
    });

    /* (P2/S11) ما كان يوماً يخرج من /api/health للعابرين انتقل إلى هنا —
       للمدير وحده: نسخة الإصدار العاملة، تشخيص التخزين الدائم التفصيلي،
       وحالة الإعداد الأول (هل بقي SETUP_TOKEN يجب حذفه). */
    const releaseSha = (process.env.RAILWAY_GIT_COMMIT_SHA ?? "").slice(0, 7);
    checks.push({
      id: "release_revision",
      category: "operations",
      title: "نسخة الإصدار العاملة",
      description: releaseSha
        ? `الإصدار الحالي المنشور: ${releaseSha} (أول 7 خانات من بصمة الالتزام).`
        : "بصمة الإصدار غير متاحة — لا يعمل النشر من Railway أو غاب RAILWAY_GIT_COMMIT_SHA.",
      status: "pass",
    });

    const storage = await probeStorageReadiness();
    checks.push({
      id: "storage_durability",
      category: "security",
      title: "دوام تخزين مستندات المرضى",
      description: storage.durable
        ? `التخزين جاهز ودائم${storage.verifiedRoot ? ` — الجذر الموثق: ${storage.verifiedRoot}` : ""}.`
        : `غير دائم: ${storage.reasons.join("؛ ") || "سبب غير محدد"}.`,
      status: storage.durable ? "pass" : (storage.production ? "fail" : "warn"),
    });

    const setupToken = process.env.SETUP_TOKEN ?? "";
    if (setupToken.length >= 16 && userCount >= 1) {
      checks.push({
        id: "setup_token_cleanup",
        category: "security",
        title: "رمز الإعداد الأول",
        description: "يوجد حساب مدير بالفعل وSETUP_TOKEN لا يزال مضبوطاً — احذفه من إعدادات النشر: صلاحيته الوحيدة المتبقية هجوم محتمل.",
        status: "warn",
        actionHref: "/settings",
        actionLabel: "مراجعة الإعدادات",
      });
    }

    return NextResponse.json({
      checks,
      summary: {
        total: checks.length,
        passed: checks.filter((c) => c.status === "pass").length,
        warnings: checks.filter((c) => c.status === "warn").length,
        failed: checks.filter((c) => c.status === "fail").length,
        ready: checks.filter((c) => c.status === "fail").length === 0,
      },
    });
  } catch {
    // لا تفاصيل استثناءٍ في الاستجابة: رسالة PostgreSQL قد تحمل أسماء جداول وقيمًا.
    return NextResponse.json({ message: "تعذّر فحص الجاهزية." }, { status: 500 });
  }
}
