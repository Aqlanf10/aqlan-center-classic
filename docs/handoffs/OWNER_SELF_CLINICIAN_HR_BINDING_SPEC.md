# وثيقة تسليم ومواصفة قبول: ربط المالك المحمي (الطبيب المالك) بملف موارد بشرية وجهة طبيب (`QA-15` / `NEW-02`)

- **المرجع الأساسي للفرع:** `integration/studio-baseline-full-governance-20261204` (PR #54)
- **الحالة الحالية:** **مكتمل ومنفّذ في `lib/owner-self-clinician-binding.ts` و`app/api/owner/self-clinician-binding/route.ts` و`app/settings/owner-setup/page.tsx` مع الإبقاء الكامل على `protected_owner_immutable` في `/api/hr/onboarding`.**

---

## 1) سبب التعارض المثبت في الكود
في المسار العام `POST /api/hr/onboarding` وملف الاختبار `__tests__/postgres/hr-b2-ready-account-onboarding.test.ts` (الاختبار `6B`، الأسطر 880–909)، ينص عقد B2 صراحةً على أن أي عملية تمر عبر `/api/hr/onboarding` وتمس `userId` أو `hr_staff` الخاص بالمالك المحمي يجب أن تُرفض برمز `403` (`protected_owner_immutable`) — **حتى لو كان المنفّذ هو المالك المحمي نفسه**.

وعليه، لا يجوز استثناء المالك داخل `/api/hr/onboarding` أو الالتفاف على حارس `protected_owner_immutable`، لأن ذلك يكسر عقد الحوكمة الأمني ويفشل اختبار B2 (`6B`).

---

## 2) المطلوب تنفيذه في مسار مخصّص ومستقل للمالك وحده

### أ) المسار المقترح
`POST /api/owner/self-clinician-binding` (مع `GET /api/owner/self-clinician-binding` لقراءة الحالة الحالية).

### ب) شروط التفويض والأمان الصارمة (Fail-Closed)
1. يُقبل الطلب **حصريًا** من جلسة المالك المحمي المثبتة (`isProtectedOwner === true` وفق ربط المالك الموثّق، وليس عبر تسمية `role === 'admin'`).
2. أي مستخدم آخر (حتى لو حمل `staff.accounts.create` أو `hr.staff.manage` أو `role = 'admin'`) يُرفض فورًا برمز `403`.
3. يجب تمرير `expectedVersion` / `expectedRevision` (CAS) و`reason` إلزامي (3 أحرف على الأقل) و`idempotencyKey`.
4. يُمنع منعًا باتًا تغيير:
   - `users.role` أو `is_active` أو كلمة المرور أو حالة المالك المحمي (`verified_owner_binding`).
   - أي صلاحيات أو نطاقات المالك (تبقى كل الصلاحيات محفوظة له).

### ج) قواعد الربط الذرّي بالمُعرّفات الثابتة (لا مطابقة بالاسم)
في معاملة ذرّية واحدة (`SERIALIZABLE` أو قفل صريح على صف المالك `FOR UPDATE`):
1. **جهة الطبيب (`parties.kind = 'doctor'`):**
   - إمّا ربط `users.party_id` بجهة طبيب موجودة صراحةً عبر `clinicianPartyId` (بشرط أن تكون `kind = 'doctor'` و`is_active = true` وغير مربوطة بحساب مستخدم آخر).
   - أو إنشاء جهة طبيب جديدة بالاسم والتخصص المحدّدين، مع **عدم اختراع نسبة عمولة افتراضية** (لا تُنسخ نسبة عامة؛ تُترك سياسة العمولة «بلا قاعدة عمولة موثّقة» حتى يقررها المالك صراحةً إن أراد).
2. **ملف الموارد البشرية (`hr_staff`):**
   - إنشاء أو ربط ملف `hr_staff` واحد فقط بـ `user_id = ownerUserId` و`party_id = clinicianPartyId` و`staff_role = 'doctor'` (أو حسب الاختيار الموثّق).
   - احترام `contractKind = 'unspecified'` بلا اشتراط راتب وبلا افتراض `0`.
   - في حال وجود `hr_staff` مسبق مربوط بالمالك، يُحدّث ربط `party_id` فقط بشكل آمن دون إنشاء سجل مكرر.
3. **التدقيق الذرّي (`audit_log`):**
   - تسجيل حدث تدقيق مستقل `owner.self_clinician_binding` يتضمن: `ownerUserId`، `clinicianPartyId` (قبل/بعد)، `hrStaffId` (قبل/بعد)، و`reason`.
   - عدم إسقاط ملكية الحساب أو تعطيله؛ وتحديث بصمة الجلسة عند تغيّر `clinicianPartyId` حتى يرى الطبيب المالك مرضاه ومواعيده كطبيب معالج فورًا.

---

## 3) معايير القبول والاختبار (PostgreSQL 18)
1. **عدم كسر B2:** يبقى اختبار `__tests__/postgres/hr-b2-ready-account-onboarding.test.ts` (#6B) أخضرًا بالكامل (`POST /api/hr/onboarding` يواصل رفض مساس المالك بـ `403 protected_owner_immutable`).
2. **المالك وحده:** اختبار يثبت أن المالك المحمي ينجح في ربط نفسه كطبيب + ملف HR عبر `POST /api/owner/self-clinician-binding`، وأن غير المالك (مدير عادي، HR، طبيب) يُرفض بـ `403`.
3. **سلامة الصلاحيات:** بعد الربط، يبقى `isProtectedOwner === true`، وتبقى صلاحيات المالك الكاملة كما هي، ولا ينشأ حساب ثانٍ ولا ملف HR مكرر ولا قاعدة عمولة افتراضية.
4. **تشابه الأسماء:** وجود جهة طبيب أخرى بنفس الاسم لا يؤدي إلى إعادة استخدامها تلقائيًا؛ لا ربط إلا بـ `clinicianPartyId` صريح أو إنشاء جديد.
5. **إعادة التشغيل / التزامن:** استدعاء مكرر بنفس `idempotencyKey` يعيد النتيجة نفسها دون تكرار صفوف، وتعارض `expectedRevision` يعيد `409`.
