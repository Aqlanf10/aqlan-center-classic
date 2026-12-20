# نظام هجرات قاعدة البيانات المُرقَّمة (P1.1 + P1-FIX)

> **الحالة:** P0 مُدمج في `main` (bd9a399). هذا المستند يصف نظام الهجرات كما وُضع في P1
> (فرع `hardening/production-readiness-p1`) — لم يُشغَّل أي migration على قاعدة الإنتاج بعد.

## الفكرة في سطر واحد

تطوير المخطط انتقل من «DDL تراكميّ داخل `ensureSchema()` بلا رقم ولا بصمة» إلى
**هجرات ملفات SQL مُرقَّمة بشهادة SHA-256 تُطبَّق داخل معاملات**، مع خط أساس
يُعتمد على قاعدة الإنتاج القائمة **بلا تنفيذ ولا فقد بيانات** — بعد إثبات توافقها
معه بمجسّ قوي (P1-FIX-1)، وتحت قفل advisory يمنع المهاجرين المتزامنين (P1-FIX-2).

## البنية

إضافات فرع الفاتورة الموحدة (اختُبرت على PostgreSQL محلي معزول فقط):

- `0059_invoice_debt_installments.sql`: جداول سداد الدين وإصداراتها وتخصيص التحصيل، دون إنشاء دين إضافي.
- `0060_historical_treatment_documents.sql`: مستند تاريخي متعدد البنود وإصدارات تصحيحه الإلحاقية، مع حماية نطاق العلاج؛ المتبقي وحده رصيد افتتاحي، دون فاتورة أو سند للمدفوع السابق.
- `0061_invoice_correction_lineage.sql`: تسلسل تصحيح الفواتير وإقراراته وبصمة ربط العلاج، مع بقاء إيصالات الأصل وتسوية المتبقي عبر التسلسل دون تكرار التحصيل.

```
migrations/
  0001_baseline_schema.sql                 ← خط الأساس: DDL + مزامنة عدادات الأعمال عبر setval
  0002_confirmation_claim_ttl_index.sql     ← فهرس تنظيف إقرارات AI المنتهية
  0003_payment_idempotency_and_reversal.sql ← مفتاح الإعادة ببصمة الطلب + رابط الردّ الجزئي
  0004_material_rate_history.sql            ← سجل نسب المواد الفعّال (TIMESTAMPTZ, append-only)
  0005_financial_append_only.sql            ← حرّاس UPDATE + DELETE للسجل المالي + رابط إبطال المصروف
  0006_appointment_lifecycle.sql             ← دورة حياة المواعيد وسجل الحالات
  0007_appointment_services_and_capacity.sql ← خدمات المواعيد وحجب المزوّد والسعة
  0008_appointment_chair_and_new_patient_snapshots.sql ← لقطات الكرسي/المريض الجديد
  0009_waiting_list.sql                      ← قائمة الانتظار
  0010_waiting_list_completion.sql           ← تفضيلات/مطالبات/سجل اتصال قائمة الانتظار
  0011_appointment_waiting_link.sql          ← ربط الموعد بقائمة الانتظار
  0012_doctor_commission_history.sql         ← سجل نسب عمولة الطبيب بوقت الحدث (P0-1)
  0013_supplier_payment_settlement.sql       ← لقطة تسوية سند المورد/المختبر + منع الزيادة (P0-2)
  0014_shift_close_expected_difference.sql   ← إغلاق الوردية: المتوقَّع والفرق والسبب (P1-3)
  0015_saved_reports.sql                     ← التقارير المحفوظة والمفضلة والقوالب المشتركة
  0016_finance_controls.sql                  ← سجل الأرصدة الافتتاحية + قيود CHECK للمال (P2-5/P2-9)
  0017_stock_supplier_link.sql               ← ربط شراء المخزون بالمورد والالتزام (P2-10)
  0018_patient_demographics.sql              ← تاريخ الميلاد وولي الأمر والرقم الوطني (P2-8)
  0019_audit_source.sql                      ← عنوان الجهاز والمتصفح في سجل التدقيق (P3-5)
  0020_expense_attachments.sql               ← مرفقات سندات الصرف append-only (P3-6)
  0021_patient_referrals.sql                 ← الإحالات الصادرة إلى الأخصائيين ونتيجتها (P3-8)
  0022_patient_referral_source.sql           ← من أين جاء المريض ومن أحاله (P3-8ب)
  0023_opening_balance_currency.sql          ← الرصيد الافتتاحي بعملته، والدفعة التي تسدّده (P1-5ب)
  0024_legacy_archive.sql                    ← أرشيف معالجات النظام القديم ودفعاته للقراءة (P1-5ج)
  0025_messaging_channels.sql                ← قنوات المراسلة (واتساب، الرسائل النصية، البريد) وسجل الرسائل (MSG-1)
  0026_visit_currency.sql                    ← عملة الزيارة وأسعار الدليل بالسعودي والدولار (DAY1)
  0027_medical_history.sql                   ← التاريخ الطبي المنظَّم (نسخ لا تُعدَّل) والعلامات الحيوية (PAT-2)
  0028_patient_identity.sql                  ← بريد المريض وقناته المفضّلة وصورته وأعلامه، وسجل موافقات التواصل (PAT-3)
  0029_planned_visit_interval.sql            ← فاصل الزيارة المخطَّطة بالأيام من قالب التخصص — لاقتراح موعد الجلسة التالية (SPEC-T4)
  0030_party_opening_balances.sql            ← الأرصدة الافتتاحية للمعامل والموردين (التزامٌ افتتاحي لا مصروف) وتصحيحاتها الإلحاقية والأرصدة المقدَّمة (FIA-1)
  0031_journal_line_currency.sql             ← عملة سطر القيد اليدوي (التاريخي = YER، وحدة إدخاله) والقيد اليدوي إلحاقيّ لا يُعدَّل ولا يُحذف (TD-REG-028)
  0032_specialty_cases.sql                   ← الحالات التخصصية (clinical_cases) وقائمة المشاكل وربط بنود الخطة بالحالة وأولويتها واعتمادياتها وسياق الزيارة (CASE-MODEL-1)
  0033_internal_referrals.sql                ← الإحالة الداخلية: امتداد patient_referrals (النوع، الطبيب المستقبِل، حالة سير العمل مربوطة بالحالة القديمة بقيد، روابط الحالة والبند والخدمة المطلوبة، خلاصة الإكمال) وappointments.referral_id (REF-1)
  0034_ortho_legacy_baseline.sql             ← الحالة التقويمية السابقة (قبل النظام) على ortho_cases: نوع اللقطة ووقتها والمطاطات والطبيب المسؤول والنظام المالي السابق والأهداف المتبقية — أعمدة قابلة للفراغ بلا تعبئة (CASE-1)
  0035_commission_case_overrides.sql         ← النسبة الخاصة بالحالة/الخطة لعمولة الطبيب — سجلٌّ إلحاقيّ (set/void يخلف سابقه) بحارس يرفض التعديل والحذف (COMM-DETAIL-1)
  0036_visit_clearance.sql                   ← إقرار جاهزية الزيارة للكرسي: visits.cleared_at/cleared_by (عمودان قابلان للفراغ؛ القائمة مشتقة لا مخزَّنة) (CHAIR-1)
  0037_patient_families.sql                  ← العائلات والضامن: patient_families (اسم العائلة، ضامنٌ مريضٌ أو من خارج المرضى لا الاثنان) وpatients.family_id/family_role — معلومةٌ وكشفٌ لا مال (PAT-4)
  0038_legacy_balance_arrangements.sql       ← ترتيب تحصيل الرصيد السابق: جدولة قسط على opening balance قائم فقط، بلا فاتورة أو principal جديد (P0-C)
  0039_ortho_adjustment_billing_decision.sql ← قرار فوترة شدّة التقويم خارج العقد: لقطة التصنيف عند التوقيع + القرار (فوتِرت/بلا رسوم) ومن قرّر — أعمدة قابلة للفراغ بلا تعبئة (P1-C)
  0040_endodontics.sql ← سير عمل علاج العصب: نوبة لكل (مريض، سن) مرتبطة بحالة تخصصية، سجلّ مهيكل لكل زيارة، قنوات بأطوالها العاملة، ملاحق إلحاقية بمفتاح طلب مقيد وفريد لكل سجل لمنع تكرار إعادة المحاولة، محمية من UPDATE/DELETE مع السماح بمسار TRUNCATE المقصود؛ قيد FDI يطابق الأسنان الدائمة واللبنية — أربعة جداول جديدة بلا مال ولا تعديل لقائم (ENDO-1)
  0041_invoice_clinical_linkage.sql ← الربط السريري للفاتورة: مفتاح إعادة للفاتورة، رابط البند المالي الحي (billed_invoice_id)، نسب سطر الفاتورة إلى بنده عبر التصحيحات (invoice_items.plan_item_id)، ومصدر البند والحالة (origin) — أعمدة قابلة للفراغ بلا تعبئة (INV-LINK B)
  0042_legacy_treatment_agreements.sql ← العلاج السابق للنظام: جدول legacy_treatment_agreements للاتفاق التاريخي (المتفق والمدفوع قبل النظام والمتبقي عند البداية بعملته وتاريخه، وبنده وحالته، وصلته بصف تاريخ الرصيد الافتتاحي) — المتبقي وحده رصيد افتتاحي، بلا فاتورة أو إيصال؛ إلحاقي بحارس لا يسمح إلا بالإبطال، وفهارس تمنع اتفاقين حيّين لنفس (مريض، خدمة، سن) أو لنفس البند — جدول جديد بلا تعديل لقائم (INV-LINK LEGACY)
  0043_legacy_treatment_coverage.sql   ← لقطة التغطية الثابتة للعلاج التاريخي: legacy_treatment_coverage_snapshots (صف واحد لكل اتفاق: نمط الموقع، والأسنان، والنطاق، والأسطح) مع دالة التحقق aqlan_legacy_coverage_site_valid حسب فئة الخدمة، وحارس يطابق الخدمة والسن المرجعي للاتفاق ويرفض التعديل والحذف المستقل — إضافية، بلا تعبئة للصفوف القديمة ولا مال ولا موافقة (INV-LINK LEGACY)
```

## إضافة HR في فرع التكامل المحلي

إضافة توثيق التقويم المحدودة في فرع `feat/ortho-assessment-strategy-v2-20261015`:

- `0051_ortho_treatment_strategy.sql`: مراجعات خطة الحالة الإلحاقية لحالة تقويم قائمة ذات جسر سريري صريح، دون إنشاء حالة أو تنفيذ مالي.
- `0052_ortho_assessment.sql`: مراجعات التقييم والقياسات الإلحاقية؛ الحسابات مسودات للمراجعة السريرية، دون منح اعتماد علاجي.

الملفان محفوظان ببايتاتهما الأصلية؛ يصبح اتحاد الملفات في هذا الفرع56 ملفًا. الإقلاع يضيفهما عبر القفل المشترك ومعاملات الملفات القائمة مع رفض الكائنات القديمة غير المسجلة وتعارضات السجل. حارس CLI المحدود اعتُمد من الجذر وطُبق قبل تخطي المسجل وداخل معاملة الكتابة؛ هذه ليست شهادة جاهزية للدمج أو التطبيق الحي.

الملفات التالية من مصدر HR المحفوظ ضمن سلسلة هذا الفرع، دون إعادة ترقيم أو تعديل محتواها:

- `0045_hr_staff.sql`: ملف الموظف وسجل تعديلاته.
- `0046_hr_tasks.sql`: المهام وتعليقاتها وقوائمها وروابطها وأحداثها.
- `0048_hr_contracts_attendance_leaves.sql`: العقود والحضور والإجازات والإعدادات.
- `0049_hr_payroll_disbursements.sql`: صرف الرواتب وأجزاؤه.
- `0050_hr_payroll_integrity.sql`: قيود سلامة مسير الرواتب والصرف.
- `0056_hr_employment_history.sql`: السجل المؤرخ الإلحاقي للموظف.
- `0057_hr_schedule_policy_versions.sql`: نسخ الجداول والسياسات، نسخة R1 ذات البصمة `8e4bf0f0adf3d2284f64bd792b3903958ce6ed62923b4cb0c61ac405b82b8791`.
- `0058_hr_temporal_write_receipts.sql`: إيصالات كتابة التاريخ الإلحاقية؛ تخصيص المنسق موثق في `docs/hr-composed-integration/MIGRATION_ALLOCATION.md`، بنفس بايتات المقترح المحفوظ.

هذه قائمة مصدر محلي وليست شهادة تطبيق على قاعدة حية. المشغّل الكامل في تركيب15 أكتوبر يسجل54 ملفًا مع0059–0061 للفواتير؛ الإقلاع يسجل امتدادات0056–0058 فقط بعد DDL القديم، دون إعادة تعبئة البيانات المالية القديمة. SQL الإيصالات المنسوخ من المقترح محفوظ بنفس البصمة؛ وصفه التاريخي بأنه غير مرقم مستبدل بسجل التخصيص الجديد. لا يُستدل على فراغ الأرقام الغائبة من غياب ملفاتها. تفاصيل الحدود وموانع الاستعادة في `docs/hr-composed-integration/SOURCE_MAP_AR.md`.

المصدر الحي لهذه القائمة هو مجلد `migrations/` نفسه — إن اختلفت القائمة أعلاه
عنه فالمجلد هو الصحيح وهذه الوثيقة هي المتأخرة.

جدول التسجيل:

```sql
CREATE TABLE schema_migrations (
  version    TEXT PRIMARY KEY,   -- "0001"
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,      -- SHA-256 لمحتوى الملف وقت التطبيق
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  adopted    BOOLEAN NOT NULL DEFAULT FALSE  -- خط الأساس المعتمد بلا تنفيذ؟
);
```

**القواعد:**
- اسم الملف: `NNNN_اسم_بالسنك_flatz_snake.sql` — غير المطابق يُتجاهل، والمكرر/الناقص
  الأول يوقف التحميل (fail closed).
- الترتيب حتمي برقم الإصدار، والبصمة تُحتسب من المحتوى؛ **تعديل ملف طُبِّق مسبقًا
  = انحراف يوقف كل شيء** — لا يُعدَّل الماضي أبدًا؛ الصحيح هجرة جديدة.
- كل هجرة تُطبَّق داخل `BEGIN … COMMIT` واحدة (PostgreSQL يدعم DDL المعاملات):
  فشلٌ في المنتصف يتراجع بكل شيء — بما فيه تسجيل الهجرة نفسها — فإعادة التشغيل
  تعيد المحاولة من نفس النقطة بأمان.
- الهجرات **إضافية** قدر الإمكان، ولا عملية هدمية إلا بموافقة مستقلة.

## استراتيجية اعتماد خط الأساس (P1-FIX-1 — مجسّ التوافق القوي)

قاعدة الإنتاج موجودة فعلًا — **ممنوع** كتابة هجرة تفترض قاعدة فارغة ثم تهدم أو
تعيد إنشاء الموجود. المسار:

| الحالة | السلوك |
|---|---|
| قاعدة **فارغة جديدة** | تُنفَّذ `0001` كاملًا (كل DDL فيه `IF NOT EXISTS`) ثم تُسجَّل. |
| قاعدة **قائمة من النظام الحالي** | **مجسّ توافق خط الأساس** (lib/baseline-probe.ts): معاملة تُتراجع دائمًا تنشئ مخططًا مؤقتًا فريدًا، تنفّذ فيه DDL 0001 حرفيًّا، ثم تستقرئ كتالوج PostgreSQL نفسه للمخططين **بنفس الاستعلامات ونفس الخادم** وتقارن. إن طابق: يُسجَّل `0001` بعلامة `adopted=TRUE` **دون إعادة تشغيل DDL خط الأساس على جداول `public` القائمة**. مجسّ التوافق نفسه ينشئ مخططًا مؤقتًا ويشغّل 0001 داخله ثم يتراجع؛ لذلك ليس «SELECT-only/zero-DDL» حرفيًا. |
| قاعدة غير فارغة **ولا تطابق** المخطط المعروف | `BASELINE_SCHEMA_MISMATCH` بقائمة الفروق الحقيقية، ولا يُسجَّل 0001 (fail closed). |

**ما يقارنه المجسّ (اتجاهًا واحدًا: المتوقَّع ⊆ الفعلي — الإضافات لا تكسر، الناقص/المغاير يكسر):**
- الجداول كاملة (55 جدولًا في 0001).
- الأعمدة: الوجود، النوع، الطول/الدقة، الإبطال (NOT NULL)، والقيمة الافتراضية حيث
  يعرّفها الأساس (بما فيها تسلسلات SERIAL مطبَّعة الأسماء).
- المفاتيح الأساسية، والمفاتيح الأجنبية بسلوك الحذف/التحديث، وقيود UNIQUE وCHECK.
- الفهارس بتعريفها الكامل بما فيها الفهارس الجزئية (شرط WHERE).
- الـtriggers الحرجة (الاسم/الجدول/التوقيت/الأحداث/الدالة).

الحتمية مضمونة بنيويًّا: الطرفان يُستقرآن من نفس الكتالوج بنفس نسخة الخادم داخل
نفس المعاملة — لا فرق عرض (rendering) ممكن. المخطط المؤقت يختفي بالتراجع فلا يبقى أثر على جداول `public`، لكن المجسّ ينفذ DDL مؤقتًا؛ لذلك لا يُستخدم كبديل عن preflight إنتاجي صارم بـSELECT فقط.

**فشل هجرة في المنتصف:** التراجع المعاملاتي يترك `schema_migrations` بلا صفٍّ لتلك
الهجرة — الحالة متسقة دائمًا، وإعادة `db:migrate` تُعيد المحاولة.

**بذور البيانات ليست هجرات:** حسابات الطاقم الافتراضية، دليل الخدمات، المخزون
المبدئي، مجموعة السيفالو المرجعية — كلها تبقى مسؤولية التطبيق عبر `ensureSchema`
(مع الانتباه أن `SKIP_SEED=true` لا يعني no-write كاملًا: توجد إصلاحات ومزامنة sequences قبل حارس البذر). لهذا **أُزيلت** عبارات
البذور/التصحيحات المضمّنة في نص `ensureSchema` الأصلي من ملف `0001` حين
استُخرج — وإلا اصطدمت الاستعادة بمفاتيح مكررة.

## قفل advisory للمهاجرين المتزامنين (P1-FIX-2)

`migrate()` يمسك `pg_advisory_lock` بمفتاح bigint ثابت مشتق حتميًّا من هوية
المشروع (SHA-256 لـ`aqlan-center-mini:schema-migrations:v1`، 48 بتًا) على **اتصال
مخصص واحد يبقى ممسكًا بالقفل طوال الrun**: قراءة الحالة → الاعتماد/التطبيق →
التحقق، ثم `pg_advisory_unlock` في `finally` دائمًا (وموت الاتصال يفكّ القفل
تلقائيًّا من الخادم).

التدفق:

```
connect (اتصال واحد مخصص)
→ pg_advisory_lock(مفتاح المشروع)
→ قراءة حالة الهجرات (بعد القفل — لا قبله)
→ اعتماد خط الأساس (بعد المجسّ القوي) أو تطبيقه
→ هجرات 0002+ بالترتيب داخل معاملات
→ تحقق نهائي
→ pg_advisory_unlock (finally)
→ release
```

النتيجة المُثبتة باختبار حقيقي (مهاجران متزامنان على PostgreSQL): الأول يمسك
ويطبّق، والثاني **ينتظر** ثم يقرأ الحالة محدَّثة فيرى up-to-date — وSQL الهجرة
يُنفَّذ مرة واحدة بالضبط. `ON CONFLICT DO NOTHING` وحده لم يكن ليكفي: هو يمنع
تكرار صف التسجيل، لا تنفيذ DDL الهجرة مرتين.

## القرارات المحاسبية في هجرات 0003–0005 (P1-FIX)

### 0003 — مفتاح الإعادة ببصمة الطلب + الردود الجزئية (P1-FIX-4/5)

- `idempotency_key` وحده ليس هو العملية: معه `idempotency_request_hash` —
  SHA-256 فوق الطلب الكانوني (الممثّل/المريض/الفاتورة/النوع/المبلغ/العملة/الأساس/
  سعر الصرف الفعلي/الطريقة/سند الأصل). نفس المفتاح بنفس البصمة ⇒ **replay** للسند
  نفسه؛ نفس المفتاح ببصمة مختلفة ⇒ `idempotency_conflict` (HTTP 409) — لا يُعاد
  سند عملية مختلفة أبدًا. الممثّل داخل البصمة (actor-scoped).
- **الردود الجزئية هي النموذج المعتمد** (قرار موثَّق): القيد الفريد الجزئي على
  `reversal_of_id` **أُزيل** — عدة ردود للسند نفسه مسموحة. الحارس: الأصل يجب أن
  يكون `kind='payment'` لنفس المريض، وبعملة الأصل نفسها (ردّ بعملة مختلفة مرفوض)،
  وبسعر صرف الأصل snapshot (المكافئ الأساسي يُحسب بسياق الأصل)، والمبلغ موجب،
  و**مجموع الردود ≤ مبلغ الأصل** — يُحسب داخل المعاملة مع `SELECT … FOR UPDATE`
  على صف الأصل فتتسلسل الردود المتزامنة.

### 0004 — سجل النسب بحسب وقت الحدث (P1-FIX-6)

- `effective_from` صار **TIMESTAMPTZ** (لا DATE): السريان لحظة كتابة، لا يومًا.
- السجل **append-only حقيقي**: لا `UNIQUE(category, effective_from)` ولا
  `ON CONFLICT DO UPDATE` — تغييران في اليوم نفسه صفّان والأحدث هو الساري.
- كتابة النسبة الحالية + سطر التاريخ في **معاملة واحدة** (`setMaterialRate`).
- **تقرير العمولة يحلّ النسبة لكل حدث تحصيل بترويخه** (وقت الدفعة نفسها) عبر
  إعادة تمثيل تغطية FIFO حدثًا حدثًا — لا النسبة السارية في نهاية مدى التقرير
  لكامل الفترة: حدث قبل تغيير النسبة يُحسب بنسبته القديمة، وحدث بعده بالجديدة،
  وتغيير النسبة لاحقًا لا يمسّهما. عند ثبات النسب تطابق النتيجة النموذج الكلي
  السابق تمامًا.

### 0005 — append-only كامل: UPDATE وDELETE (P1-FIX-3)

- حرّاس UPDATE كما كانت (الأعمدة المحاسبية).
- **حرّاس DELETE جديدة** على `payments` و`expenses` و`inventory_movements`:
  الأحداث المالية/المخزونية التاريخية لا تُحذف بDELETE عادي — من التطبيق أو من
  psql أو بتتالٍ. التصحيح أحداث صريحة: ردّ (payments)، **إبطال بقيد معاكس**
  (`voidExpense` — صف expenses سالب يشير للأصل عبر `reversal_of_id`)، حركة تسوية
  (inventory). حذف مريض له تاريخ مالي/مخزوني يُرفض مسبقًا برسالة واضحة
  (`has_financial_history`) — والحارس شبكة الأمان. أي purge قانوني/GDPR مستقبلًا:
  workflow منفصل مصرَّح ومدقَّق، ليس DELETE من النظام.

### فترة الانتقال المزدوجة (موثَّقة بوعي)

`ensureSchema()` لم يُحذف (تعليمات P1 صريحة) ولا يُقترب تقاعده قبل P2. خلال P1
يعمل المساران معًا: نفس تغييرات 0002–0005 مضافة إلى `ensureSchema` أيضًا، فالقاعدة
الجديدة من أي المسارين تتطابق، و`db:status` يتحقق. التقاعد الكامل لـ`ensureSchema`
قرار P2 بعد إثبات المسار في الإنتاج.

## الأوامر (CLI) — تصنيف بيئة الهدف (P1-FIX-8)

```bash
npm run db:migrate                 # dry-run: يعرض ما سيل فقط (الافتراضي الآمن)
npm run db:migrate -- --apply      # تطبيق (localhost فقط)
DATABASE_ENVIRONMENT=staging npm run db:migrate -- --apply --allow-remote
npm run db:status                  # تقرير حالة بلا أثر دائم؛ قد يشغّل DDL مؤقتًا متراجعًا عبر baseline probe
npm run db:verify                  # نفس الفحص — alias
```

**قواعد أمان CLI:**
- يطبع هوية الهدف (host/port/database/user) **بلا كلمات سر أبدًا**، مع تصنيف
  بيئته وأسبابه.
- الافتراضي dry-run؛ التنفيذ يتطلب `--apply`.
- **التصنيف على الهدف لا على جهاز التشغيل** (`lib/db-target.ts`):
  `DATABASE_ENVIRONMENT=test|development|staging|production` الصريح هو المصدر
  الأول؛ بدونه: المضيف المحلي ⇒ development، والبعيد داخل عملية Railway ⇒
  production، وما عدا ذلك ⇒ **unknown-remote**.
- `production` أو `unknown-remote` ⇒ **رفض بنيوي ل`--apply` و`restore:full` لا
  يتجاوزه علم في P1** — لا `--allow-remote` ولا `NODE_ENV=development` في الجهاز
  يفتحان قاعدة إنتاج. القراءة الآمنة (status/dry-run) مسموحة.
- قاعدة بعيدة مصنَّفة (staging/test) تتطلب `--allow-remote` إضافية.
- يرفض `USE_LOCAL_DB=true` (PGlite) — **لم يُنفَّذ أي أمر ضد الإنتاج في P1**.

## كشف الانحراف (P1.2 + P1-FIX-1 — db:status / db:verify)

التقرير يعرض، ويخرج بـ`exit 0` فقط إذا كان كل شيء متسقًا:

1. **الهجرات المطبَّقة** — نسخة، اسم، بصمة، وقت، وطريقة (تنفيذ أم اعتماد).
2. **الهجرات الناقصة** (pending).
3. **بصمات مخالفة** — ملف عُدِّل بعد التطبيق.
4. **صفوف مجهولة** (unknown future migration) — القاعدة هُجِّرت بإصدار كود أحدث.
5. **انحراف حرج** — جدول/عمود أساسي مفقود رغم تسجيل هجرته.
6. **مجسّ خط الأساس** (لقاعدة قائمة بلا تسجيل): نتيجة الفرق الحقيقي — جداول/
   أعمدة/أنواع/قيود/فهارس/triggers — مع بصمتي المتوقَّع والفعلي، أو قائمة الفروق
   نصًّا عند عدم المطابقة.

الـ**fail closed** مقصود: التطبيق لا «يصلح» اختلافًا مجهولًا تلقائيًا — القرار
البشري إلزامي، ولا يترك الأمر تغييرًا دائمًا في مسار الفحص؛ لكنه ليس SELECT-only حرفيًا عند تشغيل baseline probe.

## اختبارات الإثبات

`__tests__/migrations.test.ts` (PGlite — 14 اختبارًا): قاعدة فارغة ⇒ كل الهجرات؛
قاعدة قائمة ⇒ اعتماد بلا فقد؛ تشغيل ثانٍ ⇒ no-op؛ هجرة تفشل في المنتصف ⇒ تراجع
كامل وإعادة محاولة تنجح؛ بصمة مخالفة ⇒ مكتشفة وموقفة؛ صف مجهول ⇒ مُبلَّغ؛
انحراف حرج ⇒ مغلق؛ **انحرافات دقيقة (عمود محذوف/نوع مختلف/فهرس محذوف) ⇒
BASELINE_SCHEMA_MISMATCH ولا تسجيل**؛ dry-run لا يكتب شيئًا؛ أسماء غير صالحة
تُتجاهل؛ الترتيب حتمي.

`__tests__/postgres/` (PostgreSQL حقيقي): مجسّ التوافق على قاعدة حقيقية
(baseline-adoption — 10 اختبارات: اعتماد سليم + 7 حالات انحراف DENY + عرض الفروق)،
المهاجرون المتزامنون بقفل advisory (migration-advisory-lock — 4 اختبارات بينها
«SQL ينفَّذ مرة واحدة» وفكّ القفل بعد الفشل)، حرّاس DELETE (append-only-delete —
6 اختبارات)، الردود الجزئية المتزامنة (payment-concurrency — 9)، وتدريب
الاستعادة الكامل (restore-drill — 8).

## حدود معروفة (صراحة كاملة)

- لم يُطبَّق النظام على قاعدة الإنتاج بعد — أول تشغيل تشغيلي سيكون قرار P2.
- `ensureSchema` ما زال يركض عند أول طلب لكل عملية (بارد) — إبطاء أول طلب
  يُعالَج في P2 بتقاعد المسار القديم.
- أداة كتابة الهجرات يدوية (اكتب الملف بنفسك) — لا توليد آلي؛ هذا مقبول
  بمعدّل تغيّر المخطط الحالي وموثَّق.
- مجسّ خط الأساس يقارن الاتجاه الحرج فقط (المتوقَّع ⊆ الفعلي) — الكائنات
  الإضافية في القاعدة القائمة لا تُبلَّغ كفروق لأنها لا تكسر التشغيل/الهجرات.


## إضافة هجرة جديدة — القائمة الكاملة (0012 وما بعدها)

منذ 0012 تتبع كل هجرة النمط نفسه: المخطط يُعرَّف **مرة واحدة** ثابتًا نصيًّا في
TypeScript، ويُطبَّق من المسارين (الهجرة و`ensureSchema`) بالنص نفسه حرفيًّا.
الخطوات بالترتيب — نسيان أيٍّ منها يُسقط CI:

1. `lib/<الميزة>-schema.ts` يصدّر ثابتًا (مثل `EXPENSE_ATTACHMENTS_SQL`) — DDL
   إضافي فقط و`IF NOT EXISTS` حيث أمكن. قيد CHECK على جدولٍ فيه بيانات قديمة
   يُضاف `NOT VALID` حتى لا يفشل الإقلاع على صفٍّ قديم.
2. `migrations/NNNN_<الاسم>.sql`: أسطر تعليق `--` في الأعلى، ثم نصٌّ **مطابق بايتًا
   ببايت** للثابت.
3. `lib/db.ts` ← `ensureSchema()`: `await getPool().query(<الثابت>)` بعد آخر خطوةٍ مماثلة.
4. اختبار وحدة `__tests__/<الميزة>-schema.test.ts` يثبت تطابق جسم الملف مع الثابت.
5. `scripts/verify-schema-ownership.ts`: ارفع `Array.from({ length: N })` إلى رقم الهجرة الجديدة.
6. `__tests__/postgres/schema-ownership.test.ts`: أضف الإصدار إلى القائمة، وارفع طول
   السجل، وعدد الجداول إن أضفت جدولًا.
7. أعد توليد عقد المخطط على PostgreSQL 18: `npm run schema:contract`، والتزم
   `schema/current-schema-contract.pg18.json` مع التغيير.
8. شغّل `npm run verify:full` محليًّا على `docker compose up -d pg18` قبل فتح الطلب.

لا تُعدَّل هجرةٌ دُمجت أبدًا — التصحيح هجرة جديدة برقمٍ تالٍ.

## بوابة توصيف ملكية المخطط (تحضير TD-01A)

`npm run schema:ownership:verify` يبني مسارين مستقلين على PostgreSQL 18 محلي مؤقت:
سلسلة الهجرات كاملةً (0001 حتى آخر هجرة في `migrations/`) و`ensureSchema()`. يقارن الكتالوج تفصيليًا في الاتجاهين،
ويفصل `schema_migrations` عن مخطط التطبيق، ويرفع أثرًا sanitized في CI.
هذه البوابة تحضير فقط: `TD08A_COMPLETE=NO` و`TD01A_COMPLETE=NO` و
`PRODUCTION_WRITES_ALLOWED=NO`. لا اتصال staging/Production ولا adoption.


## Strict read-only preflight (`db:preflight`)

For TD-REG-001 evidence collection, use `npm run db:preflight` with an explicitly
provided `DATABASE_URL`; remote targets additionally require `DATABASE_ENVIRONMENT`.
First verify connection provenance from the running web service, not merely a
project/database service name. MINI’s existing `databaseUrlForProject` resolver
rewrites Railway’s raw default database to `aqlan_center_mini_v2`; this CLI reuses
that exact resolver and rejects a different Railway project. When running outside
Railway against Production, supply the verified effective database URI (the
Production guard rejects the old default database). A database name alone still
does not establish the host/service binding; never infer app adoption from another
service’s catalog. No credentials belong in the resulting artifact.
The command deliberately does not load `.env` files. Keep URLs/credentials in the
process environment, never in reports or committed files. The supported database
major is PostgreSQL 18. `--help` requires no connection.

This extends the existing `lib/schema-preflight.ts` owner and reuses the catalog
projector. A dedicated connection starts `REPEATABLE READ READ ONLY`, verifies the
server-enforced mode, pins catalog search path, and applies connection 5s, statement 5s,
lock 1s, idle-transaction 10s and whole-transaction 30s limits. A client watchdog
bounds connect/inspection to 40s even if the network stops responding. Cleanup
has a separate 2s limit and force-closes only its dedicated socket if needed.
No success JSON is published before cleanup completes. It performs no
application-row or sequence-value reads, DDL/DML, advisory locking, runtime
initialization, baseline probe, migration execution, adoption or repair.

JSON contains catalog section counts/hashes and registry existence, pending/unknown
versions and checksum/name mismatches. Registry relation/column/row shape must be
valid; inaccessible or malformed evidence fails closed with no partial report.
Connection identities, credentials, SQL bodies and raw server errors are omitted.
`exit 0` means evidence collection completed, even for an absent registry or recorded
mismatch; inspect `registry.matchesFiles`. `exit 1` means incomplete/failed collection.
Stable validation codes (for example `PG_VERSION_UNSUPPORTED`, `REGISTRY_ROWS_INVALID`)
and PostgreSQL SQLSTATEs identify the failure without raw server text.
Both `schemaEquivalence: NOT_ASSESSED` and `adoptionAssessment: NOT_PERFORMED` remain
explicit even when every checksum matches. Hashes alone are not adoption proof.

The existing `db:status` / `db:verify` path can run rollback-scoped baseline DDL on an
unregistered nonempty database. It is not a substitute for this strict preflight.
No Production connection is part of the test suite or command installation. Live
adoption, runtime-DDL retirement and seeds remain separately governed work in the
[canonical roadmap matrix](MASTER_ROADMAP_GAP_MATRIX.md).

### Packaged operator command

The source command above uses build/development tooling. Production images package
the same command explicitly, including its JavaScript PostgreSQL driver and exact
immutable migration assets. `npm run build:preflight` creates `.preflight/`; Docker
copies it to `/app/preflight`. Building uses the locked development dependencies
installed by `npm ci` (tsx and esbuild). The delivered artifact needs Node 22, with
no TypeScript runner or runtime `node_modules` install. Build/smoke steps do not
execute migrations or connect to a database. Build environment values are
not substituted into the bundle; CI checks a synthetic secret canary and copied SQL
checksums. The manifest records bundle/notices hashes, the exact migration inventory and
version/license provenance for every bundled dependency. Third-party notices are
included. Before loading the database driver, the packaged entry validates that
manifest and rejects missing, changed or extra migration files, a damaged bundle,
or missing notices. This detects incomplete/corrupt packaging relative to its
emitted inventory; it is not cryptographic attestation of a malicious build.
Native-driver environment overrides are explicitly rejected with a redacted error;
the native dependency is not loaded from any ambient runtime path.

For a connection-free smoke check inside an authorized service executor:

```sh
node /app/preflight/runner/run.mjs --help
```

After separately verifying that executor is the actual MINI web service with its
existing connection environment, an authorized metadata-only run is:

```sh
DATABASE_ENVIRONMENT=production node /app/preflight/runner/run.mjs
```

This sets a classification for that process only. It does not alter service
settings, credentials, startup, health checks, or schema. The existing project and
logical-database guard still applies. Do not paste a connection URI into commands,
logs or reports, and do not use a similarly named default database as evidence.
Packaging does not itself authorize or perform a live run; if no verified service
execution path is available, actual MINI catalog/registry evidence remains pending.

The normal image command remains `node server.js`; preflight is never automatic
startup work. The packaged workflow is exercised against isolated PostgreSQL 18,
from a directory outside the repository, with no developer dependency fallback.

### Optional bounded fingerprint drilldown

`--fingerprint-drilldown` is the only additional inspection flag, supported by
both the source CLI and packaged runner. It adds evidence for **columns,
constraints and internalTriggers only**, from the exact same enforced read-only
snapshot and canonical projector. No extra database query, normalization,
initialization, seed, migration executor or adoption path is added. All default
report fields and all eleven aggregate hashes remain unchanged when omitted.
Write flags and combined/duplicate flags are rejected. The only detail selector is
`--fingerprint-drilldown=SECTION:BUCKET`, where SECTION is one of the three names
and BUCKET is exactly two lowercase hex digits from `00` through `3f`.

The optional report includes exact numeric `server_version_num` (for example
180004), domain-separated identity/entry/property SHA-256 fingerprints, and the
disclosure-policy digest. CLI provenance records exact source-file and migration
inventory hashes. Packaged runs also record the verified bundle and manifest
hashes; source runs explicitly return null for those two packaged identities.
Artifact manifest v2 binds the source-file inventory, including the disclosure
policy, to constants embedded in its integrity-checked bundle. This is
reproducible inventory evidence, not signed build/deployment attestation.

Disclosure is deliberately asymmetric:

- Identities must match the committed source-known allowlist, including key,
  table and name. Unknown identities contribute **counts only**, never their
  names, identity hashes, value hashes or per-object records
- Only explicitly classified structural numeric/boolean properties or
  source-known textual values may receive fingerprints. Unknown SQL, defaults,
  identifiers or other text produce `WITHHELD`; no hash of that property is
  emitted, and the complete entry hash is null. Unexpected property/wrapper
  fields are count-only and likewise suppress the entry hash; missing fixed
  properties are marked `MISSING`
- Source-known identity and property values are not encryption secrets.
  SHA-256 is **not encryption**; low-entropy values can be inferred by dictionary
  comparison. The unchanged pre-existing aggregate hashes retain their existing
  evidence/privacy boundary, including when detailed evidence is withheld
- Arrays preserve duplicate multiplicity. Constraint renames and ordinal
  history remain differences; generated internal-trigger OID names are treated
  only by the existing projector. No new normalization or expansion of the
  sixteen open-convergence findings is performed

The internal optional projection refuses over 5,000 entries in any selected
section or over 4 MiB of compact filtered evidence. The operator CLI never emits
that full multi-megabyte projection. `--fingerprint-drilldown` emits a compact
64-bucket count/digest summary per section. An identity's first hash byte modulo
64 selects its bucket; bucket arrays retain multiplicity and contain only
already-filtered evidence. Unknown identities stay in global count-only totals.
A detail selector emits one bucket, its count/digest and complete filtered
entries, plus global count/withholding totals. Every response retains the full
original aggregate catalog and provenance/version evidence.

Optional CLI stdout is one complete JSON line, with a hard **48 KiB including
newline** limit. An oversized bucket fails closed with
`FINGERPRINT_RESPONSE_LIMIT`; it is never silently truncated. Current isolated
runtime evidence has 26 entries in its largest column bucket and 24 in its
largest constraint bucket (about 35 KiB of detail before provenance); full
three-section raw detail was 3.8 MB/50,570 lines and must not be pasted through
Console scrollback. Hashes can validate a fully captured JSON response; they
cannot prove that a terminal captured a missing/truncated response. Future
oversized buckets need a separately reviewed narrower capture route.
Failure gives no partial success report.
It contains no application rows, mutable sequence state, connection identity,
role identity, credential, raw SQL definition or raw default expression.
Withheld evidence is not evidence of equivalence or a known harmless difference.

`schema/preflight-disclosure.pg18.json` was generated against isolated PostgreSQL
18.4 from the numbered and runtime source schemas at the tree of main
`250aa99c07fed6575d3560c674e62222fb2b316c`. Reproduce a **review candidate** with
`node --import tsx scripts/generate-preflight-disclosure.ts` under the existing
ownership harness's clean test environment and loopback-only `aqlan_p1_test`
target. This offline-only script creates/drops generated disposable databases
from `template0` through the existing guarded harness and rejects a nonempty
initial public/user catalog or event triggers before either builder runs. A
private synthetic `template1` canary must not affect generated policy. Other
harness callers retain their existing template choice; it is not shipped in the operator bundle.
It never expands policy from live catalog content. Review source changes before
committing any regenerated policy; do not add Production unknowns automatically.
CI regenerates the policy from fresh source schemas and checks exact equality.

Invoice continuation, 2026-10-14: regenerated the disclosure candidate on disposable
PG18.6 from the reviewed 0059–0061 source additions. The two removed/replaced legacy
constraint fingerprints follow 0060's explicit amount/opening constraint replacements;
the remaining differences describe the new debt, historical-document and invoice-correction
objects. No operator database was queried. Exact regeneration and the private template1
canary tests passed; the equality and disclosure guards remain unchanged.

Each selector invocation has its own read-only snapshot. Combine captures only
when **all eleven aggregate hashes/counts, registry evidence, source/projector/
policy/bundle provenance and exact server version match** across every response.
A change invalidates cross-capture attribution; restart the comparison rather
than guessing or merging inconsistent snapshots. Node/ICU versions are recorded
for reproduction. Map identities locally by `fingerprintIdentity`
against those same source catalogs. A missing known identity plus withheld counts
may indicate a rename; it does not identify or authorize disclosure of the new
name. Property hashes localize reviewed structural differences; `WITHHELD`
localizes only the affected known object/property and requires a separately
reviewed next step. Neither outcome permits adoption or runtime-DDL retirement.
This implementation and its tests perform **no Production drilldown execution**.

### 0063_invoice_currency_reclassification.sql

إعادة تصنيف تسوية فاتورة من YER إلى SAR بسجل غير نقدي وإثبات مستقل لكل سند.
لا يغيّر النقد أو أرقام السندات أو مبالغها أو أسعار صرفها. يُسجّل العقد في
مسار التهيئة المضاف تحت قفل الترحيلات نفسه. لا يتطلب HR 0062. ترحيل محلي قيد
التحقق؛ لم يُطبّق على قاعدة حية. استعادة البيانات تُدرج السندات أولًا، ثم وثيقة
إعادة التصنيف وأحداثها، وتتحقق من اكتمال التغطية عند الالتزام.

### 0064_approved_agreement_principal.sql

Explicit full financial approval of a treatment agreement. Adds immutable source
and terms records and guards against duplicate principal and silent changes to
approved sources. No automatic historical posting or backfill. Clinical consent
alone creates no approval record.0062 remains reserved for HR. Runtime/CLI use
identical SQL/checksum. See [design and limits](review/approved-agreement-principal/design.md).

### 0065_inventory_purchase_receipts.sql

Durable retry outcomes for the existing inventory purchase command. Adds only
`inventory_purchase_receipts`: a globally unique request key, authenticated actor,
versioned request digest, and an allowlisted immutable committed result or terminal
business rejection. A committed outcome references exactly one stock movement;
stock, optional supplier payable, mandatory audit and outcome share one transaction.
No raw request body, historical backfill, expiry or key cleanup is introduced.

Numbered and existing checksum-checked runtime registration use identical SQL.
The Production/unknown-remote migration CLI `--apply` guard is unchanged. Release
verification requires the packaged strict read-only preflight to confirm 0065 is
registered without name/checksum mismatch; health alone is not migration proof.
Historical registry differences must remain separately disclosed.

Preserve this table and all outcome keys on rollback. New versioned purchase
envelopes fail closed on older code; never downgrade uncertain retries to unkeyed
writes. Demo reset refuses before backup when any committed or rejected outcome
exists. Only a genuinely empty table may join the existing reset truncation under
the reviewed serialization/table locks and an empty-table trigger recheck; receipts
are not an unconditional wipe target. See [protocol and release limits](INVENTORY_PURCHASE_RETRY.md).

### 0066_agreement_delta_amendments.sql

Append-only agreement price-increase event and difference-only invoice lineage. A logical collection can allocate across the original source and difference invoices with an immutable group receipt. Existing invoices, receipts and historical records are not revised. Production rollout is blocked until the precise PG18, HTTP, chronology, statement, checkout and migration parity checks pass; neither this migration listing nor CI alone authorizes a production deploy.


### 0067_patient_appointment_history_index.sql

Adds only the nonunique B-tree `appointments_patient_history_idx` on
`appointments (patient_id, scheduled_date, scheduled_time, id)` for patient-scoped
keyset reads. Numbered and checksum-checked runtime registration use identical
SQL. There are no table, row, financial-write, reader or reset-ownership changes.
0066 and 0068 remain owned by the independent finance work in PR #408;
this integration composes their unchanged SQL with 0067. Both application orders
must preserve catalog, registry and rows; re-run that proof if migration bytes change.

This is ordinary transactional `CREATE INDEX`, not `CONCURRENTLY`: writes can
wait during the build, existing writers can delay it, and application readiness
waits for migration completion. Review actual database size, traffic, storage,
lock/statement limits and a maintenance window before deployment. Keep the
Production/unknown-remote CLI apply prohibition and all existing safeguards.
The synthetic benchmark demonstrates reduced read work, not a reader correctness
fix, a universal scan bound or a Production latency/zero-downtime promise. See
[measurement, migration-order proof and deployment limits](../PATIENT_APPOINTMENT_HISTORY_INDEX.md).

### 0068_collection_attempt_retirements.sql

Durable proof for a collection attempt key. `POST /api/payments/attempts/retire` records a key only when no receipt (`payments.idempotency_key`) and no split collection group carries it; afterwards no receipt or group may use that key. The retirement insert and every keyed receipt/group insert take the same per-key transaction advisory lock, so a send still in flight is waited for and reported as `committed`. Each row binds the proof to the attempt's patient, operation (`payment`/`installment`), SHA-256 of the exact saved request body and the user who sent it; only that user's live money session may retire it, and a repeat must present the identical attempt. Rows are permanent history: no update or delete, no patient cascade (patient delete and merge treat them as financial footprint), and TRUNCATE only of an empty table. A factory reset refuses before backup or deletion while any row exists (`protected-collection-attempt-history`), because a reset restarts identities while sessions survive. Validation only: no rows are generated, so a backup replay passes. Reserved on #408 before use; `0067` belongs to the nonfinancial appointment index (#417). Neither this listing nor CI authorizes a production deploy.

### 0069_unpaid_currency_transitions.sql

Currency correction of an **unpaid** invoice lineage in any of the six YER/SAR/USD directions, through the existing correction path and the existing 0063 transition document. A direction other than YER → SAR is accepted only while no receipt has ever referenced the lineage (row lock on the lineage invoices, then a receipt check), and never carries receipt events; a second currency change on a lineage stays refused. Target amounts are the replacement's explicit lines — never an exchange rate. Validation only, so a backup replay passes (proved by a SAR → USD restore round trip). This replaces the #392 candidate design, whose claim trigger issued the target invoice on INSERT and made any database holding one such correction unrestorable. Neither this listing nor CI authorizes a production deploy.

### 0078_agreement_reconciliation.sql

Registers the append-only classic-agreement reconciliation header, exact source
invoice membership and permanent rejected-attempt identities. Adoption records
agreed principal minus already billed principal (not minus payments); only a
positive unbilled remainder creates a difference invoice. A zero remainder
records adoption without a zero-value invoice. Existing invoices, payments,
cash movements and historical commissions are not rewritten or backfilled.

Numbered and checksum-checked runtime registration use identical SQL. The
historical proposal comments in the SQL are retained to preserve the reviewed
checksum; registration is now supplied by the migration registry. Intermediate
reserved numbers are not introduced by this standalone change. Membership and
immutable-history guards preserve source ownership and operation identities.
Backup/restore and empty-reset ownership include all three tables; a reset must
refuse when reconciliation or rejection history exists, rather than erase it.

Require exact-head PostgreSQL, schema/ownership, populated SQL/full-archive
restore, HTTP/browser retry and Staging acceptance evidence before release.
Neither this listing nor passing unit tests alone authorizes Production rollout.

### 0087_agreement_reminder_metadata.sql

Additive replacement of the reconciliation terms guard permits only
`plan_installments.last_reminder_at` to change on reconciled installments.
Whole-row JSON equality excluding that field keeps all other current and future
columns immutable; INSERT/DELETE and invoice-item guards remain unchanged.
Published 0078 bytes and its registry checksum are preserved. Numbered and
runtime 0087 SQL are identical and checksum checked. Reminder timestamps and
mandatory audit rows commit together in one transaction, including bulk requests.

An application rollback does not undo this migration: old 480 startup preserves
the new guard, but its old preflight manifest reports 0087 as unknown. Do not
delete registry history to hide that mismatch. Exact-head CI and Staging
acceptance remain required before Production rollout.


### 0089_lab_shade_specification.sql

Adds nullable, versioned `lab_orders.shade_specification` JSONB for explicit
per-tooth cervical, body and incisal/occlusal shade selections. The immutable
validator and CHECK constraint accept only valid FDI identities and the reviewed
VITA classical / 3D-MASTER guide-code pairs, reject duplicate teeth and unknown
keys, and preserve SQL NULL for orders without structured shade instructions.

Existing global shade strings and tooth roles are not rewritten, inferred or
backfilled. Numbered and checksum-checked runtime SQL use identical bytes.
Migration 0088 remains separately reserved; this change does not fill that gap.
Application shade edits commit their audit record in the same transaction and
use the previously observed specification to reject stale writes. Rollback of
application code must not delete the new column or migration registry history.
Exact-head CI and Staging verification remain required before Production rollout.

### 0095_ortho_privacy_permissions.sql

Adds granular orthodontic privacy and permission governance (`users.is_owner`,
`ortho_permission_rules`, `ortho_permission_delegations`, and append-only privacy
audit records) separating True Owner authority from standard administrative roles
across nine scope levels (`global`, `branch`, `doctor`, `patient`, `case`,
`section`, `tab`, `field`, `operation`) with bounded expiration and revocation
history. Provisional numbering leaves `0090` reserved for cross-branch coordination.
Neither this listing nor CI authorizes a Production rollout.

### 0096_ortho_adjustment_photos.sql

Adds chairside orthodontic adjustment draft/idempotency columns
(`ortho_adjustments.is_draft`, `client_request_key`, `performing_doctor`),
adjustment lock/reopen governance, and `ortho_adjustment_photos` linking
multi-view clinical photographs (`before_procedure`, `during_procedure`,
`after_procedure`, `general`) directly to `patient_documents` and `visits`
without storing binary blobs in PostgreSQL. Neither this listing nor CI
authorizes a Production rollout.

### 0097_ortho_advanced_workspace_ai.sql

Adds `ortho_case_workspaces` (versioned JSONB clinical workspace with optimistic
concurrency control, cephalometric calibration/dual-clinician approval metadata,
and educational photo consent flags) alongside `ortho_ai_usage_logs` for governed,
PHI-guarded orthodontic AI assistance (`local_deterministic` and
`external_educational` modes). Neither this listing nor CI authorizes a
Production rollout.

### 0098_insurance_billing_automation.sql

Adds billing and insurance automation tables (`insurance_companies`,
`insurance_approvals`, `insurance_payments`) and `insurance_receipt_number_seq`
for documented insurer approvals, patient/insurer receivable reclassification
(`1202` vs `1201`), partial insurer settlements, and append-only insurer refunds
with strict per-currency isolation and idempotency keys. Neither this listing
nor CI authorizes a Production rollout.

### 0099_insurance_company_settings.sql

Adds optional default coverage policy columns on `insurance_companies`
(`default_coverage_percent`, `max_coverage_minor`, `default_currency`, `notes`)
with non-negative/percentage CHECK constraints to prefill insurer approval drafts
without altering historical invoices or posted approvals. Neither this listing
nor CI authorizes a Production rollout.

### 0100_staff_capability_grants.sql

Adds additive, backward-compatible staff capability governance tables
(`staff_owner_bindings`, `staff_access_profiles`, `staff_access_audit`) with
singleton verified-owner binding, optimistic version concurrency, and append-only
permission change audit records while preserving Zero-Drift role baselines for
accounts without a custom profile row. Neither this listing nor CI authorizes a
Production rollout.



Trial release: migration 0095 no longer grants ownership according to account order.
Fresh installs record the new file digest. The exact previously released digest
`eca0ea806e0d69ae68b6796afa0f93e597e5cc936b6bb32d0aa58a54eaa7e86e`
remains recognized on startup and by the migrator, without replaying the migration
or changing its registry row. Status and exact-file preflight intentionally still
show the historical checksum difference. Unexpected digests remain blocked.

No web request or startup event can enroll an owner. An explicit operator-configured
`CLINIC_OWNER_USER_ID` is authoritative; otherwise only a database singleton with
a recognized operator/owner-proof/verified attestation is eligible. Unrecognized,
blank, demo-in-hosted and inferred bindings are not erased or promoted; they
require separate operator review. The historical `users.is_owner` bit is not
authorization. No accounts or grants are rewritten as part of this change.


### 0083–0086 (M4 Inventory, Procurement, Custody & Supplier Finance)

- `0083_inventory_procurement.sql`: ملفات الأصناف، مواقع التخزين، نسخ وحدات العبوات، سياسات الاعتماد، وطلبات وأوامر واستلامات الشراء والحجر.
- `0084_inventory_custody.sql`: عهدة الأطباء ودفترها، الجرد الميداني، قرارات الهدر، والتسويات الدورية.
- `0085_inventory_supplier_finance.sql`: فواتير الموردين ومطالبات أرقامها الحصرية وربطها باستلامات الشراء.
- `0086_inventory_command_lifecycle.sql`: إيصالات دورة حياة أوامر المخزون والمشتريات ومنع تكرار التنفيذ.


### 0095–0099 (OrthoCore Privacy, Chairside Photos, Workspace & Multi-Currency Insurance)

- `0095_ortho_privacy_permissions.sql`: قواعد خصوصية وصلاحيات وحدة تقويم الأسنان، التفويضات المقيّدة، وسجل تدقيق الخصوصية (دون المساس بجدول `users` أو إضافة عمود ملكية موازٍ).
- `0096_ortho_adjustment_photos.sql`: صور جلسات الشدّة السريرية وأقفال اعتماد الجلسات ومفاتيح عدم التكرار.
- `0097_ortho_advanced_workspace_ai.sql`: مساحة عمل تقويم الأسنان المتقدمة (`ortho_case_workspaces`)، القياسات والتحليلات المعتمدة، وسجل استخدام المساعد الذكي المحكوم.
- `0098_insurance_billing_automation.sql`: شركات التأمين وموافقات الفواتير وسندات التحصيل والرد بعملة الفاتورة الأصلية مع قيود يومية مزدوجة.
- `0099_insurance_company_settings.sql`: نسب التغطية الافتراضية وسقوف التغطية ورموز حسابات الذمم والتسوية لشركات التأمين.

### مسار مرشح التحويل التجريبي

| الهجرة | الأثر |
|---|---|
| `0100_staff_capability_grants.sql` | جداول سجل الصلاحيات التاريخية وربط المالك من الإصدار `53c4be78`. |
| `0101_lab_dispatch_and_units.sql` | إرسالية تيجان مستقلة وربط إذن الطباعة بحساب الموظف والمهمة والطلب. |
| `0102_supplier_partial_returns.sql` | مرتجع صنف من دفعة مستلمة، مع حركة مخزون وإشعار دائن مرتبطين بالمستحق. |
| `0103_patient_number_series.sql` | سلاسل ملفات يحددها المالك وهوية مُصدر مستقلة عن اللقطة. قواعد #52 التي سجلت نفس البصمة عند `0100` تحتفظ بصفها وإصدار أرقامها عبر مسار التوافق المقيّد. |
| `0105_supplier_advances_and_opening_import.sql` | دفعات المورد المقدمة المرتبطة بأوامر الشراء وتسويتها (P21)، ودُفعات استيراد الأرصدة التاريخية المعيدة للمطابقة (P33). |
| `0106_owner_setup_tokens.sql` | رموز إعداد حساب المالك المجزّأة قصيرة العمر والمربوطة بالحساب والبيئة (للاستعمال مرة واحدة مع استهلاك ذري وتدقيق غير سرّي). |
| `0107_hr_person_identity_and_lifecycle.sql` | جداول ربط هوية الموظف والطبيب بمعرّفات صريحة (ملف HR، حسابات الدخول، والجهة المالية/السريرية)، ومفاتيح منع التكرار للتسجيل الموحّد، وفصل تعليق الدخول الأمني الفوري عن إنهاء الخدمة اللحظي والمؤرخ بتوقيت المركز. |
| `0108_lab_operations_custody_and_agreements.sql` | سلسلة حيازة قطع المعمل (8 تسليمات + إغلاق الطبيب التاسع وتدوير التعديل)، انتقال المسؤولية عند الغياب، محاولات التواصل والمواعيد المرتبطة بأمر المعمل، المطابقة اليومية للأدراج، لوحة الاستثناءات المستمرة، واتفاقيات المعامل. |
| `0109_prescription_doctor_snapshot.sql` | عمود اختياري لحفظ اسم الطبيب عند إصدار الوصفة؛ تبقى الوصفات السابقة بلا اسم تاريخي إن لم يُحفظ أصلًا. |
| `0110_radiology_requests.sql` | جدول مستقل لطلبات الأشعة مرتبط بالمريض والطبيب، مع قيد يمنع تكرار طلب الإصدار للمريض والمُصدر نفسيهما وفهرس لسجل المريض. |

## إيصالات التكامل فوق Studio

| الملف | أثره |
|---|---|
| `0074_lab_work_intents.sql` | يرد أصل الملف وبصمته في [جرد الهجرات](security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv). |
| `0079_ortho_followup_coverage.sql` | يرد أصل الملف وبصمته في [جرد الهجرات](security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv). |
| `0080_patient_numbering.sql` | يرد أصل الملف وبصمته في [جرد الهجرات](security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv). |
| `0081_invoice_archive.sql` | يرد أصل الملف وبصمته في [جرد الهجرات](security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv). |
| `0082_invoice_service_additions.sql` | يرد أصل الملف وبصمته في [جرد الهجرات](security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv). |
| `0104_studio_numbering_handoff.sql` | حجز مُصدر Studio إلى أن يثبت سجل الإصدار المنفصل ويُقفل المصدر القديم. |
