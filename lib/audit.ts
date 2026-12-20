/**
 * سجل التدقيق — المنطق الخالص.
 *
 * المبدأ الخامس في الدستور: **تاريخٌ واحد قابل للتدقيق**. وهو المبدأ الوحيد الذي لا
 * يُطلب منه أن «يعمل» بل أن **يشهد**.
 *
 * والسؤال الذي يُبنى له سؤالٌ يُطرح مرة واحدة في السنة ولا جواب له بلا سجل: «من ألغى
 * فاتورة المريض الفلاني؟» و«من غيّر سعر الدولار قبل الجرد؟» و«من فتح صلاحية
 * الصندوق لهذا الموظف؟». وفي عيادة يعمل فيها أكثر من شخص، غياب الجواب ليس نقص
 * ميزة — هو أن **الثقة تُبنى على الظنّ**، وأن الخطأ الصادق لا يُفرَّق عن غيره.
 *
 * والقاعدة الحاكمة: **يُكتب ولا يُقرأ منه إلا للمراجعة، ولا يُحذف ولا يُعدَّل أبدًا** —
 * لا من الواجهة ولا من مسار برمجي. سجلٌّ يمكن محوه يشهد لمن يملك محوه وحده.
 */

/** الأفعال المسجَّلة. قائمة مغلقة عمدًا: نصٌّ حرّ يجعل السجل غير قابل للتصفية. */
export type AuditAction =
  | "invoice.create" | "invoice.cancel" | "invoice.correct" | "invoice.status"
  | "insurance.company.create" | "insurance.company.update"
  | "insurance.approval.create" | "insurance.approval.void"
  | "insurance.payment.create" | "insurance.payment.refund"
  | "payment.create" | "payment.refund" | "payment.idempotent_replay"
  | "payment.recover_installment" | "payment.attempt_retire"
  | "debt_repayment.create" | "debt_repayment.revise" | "debt_repayment.cancel" | "debt_repayment.collect"
  /* (RC-1) تصحيح سند قبض خطأ: عكسٌ + سندٌ بديل (أو إبطالٌ وحده) — بسببٍ مكتوب. */
  | "payment.correct"
  | "expense.create"
  | "shift.open" | "shift.close"
  | "lab.dispatch.grant" | "lab.dispatch.revoke"
  | "patient.create" | "patient.update" | "patient.number.change" | "patient.numbering.configure"
  /* (P2-7) دمج ملفٍّ مكرَّر في الملف الأصلي. */
  | "patient.merge"
  /* (P1-5) استيراد دفعة مرضى من ملف المركز القديم — ببصمة الملف. */
  | "patient.import"
  /* (P2-12) جولة التذكير الآلي بواتساب للأعمال — أرقامٌ فقط. */
  | "reminder.auto"
  /* (MSG-1) قنوات المراسلة: تغيير إعداد قناة (بلا قيمة السرّ)، وإرسال رسالة عبر قناة خارجية. */
  | "messaging.channel.update" | "messaging.send"
  | "patient.medical_history" | "patient.vitals"
  /* (PAT-3) صورة المريض، وقيد موافقة التواصل (منح/سحب). */
  | "patient.photo" | "patient.contact_consent"
  /* (P1-5ج) استيراد معالجات النظام القديم ودفعاته — ببصمة الملفين. */
  | "legacy.import"
  /* (P1-6) سعر إجراءٍ خالف الدليل (خصم/رفع/خدمة غير مسعّرة) — بسببه وقراره. */
  | "visit.price_override"
  /* (P1-4) الجهات والخدمات وأسعارها — كانت تتغيّر بلا أثر. */
  | "party.create" | "party.update"
  | "service.create" | "service.update" | "service.prices.batch" | "service.prices.provisional"
  | "plan.create" | "plan.create_v2" | "plan.installment" | "plan.status" | "plan.consent" | "plan.financial_approval" | "plan.agreement_reconciliation" | "plan.agreement_reconciliation_refused" | "plan.agreement_delta_amendment" | "plan.approved_collection" | "plan.proposal_contact"
  /* (FIA-1) الأرصدة الافتتاحية للمعامل والموردين: دَينٌ سابق وتصحيحه، ورصيدٌ مقدَّم وإلغاؤه. */
  | "party_opening.create" | "party_opening.adjust" | "party_advance.create" | "party_advance.void"
  /* (FIN-5) سعر بند خطةٍ خالف الدليل عند إضافته لخطة قائمة — بسببه وقراره. */
  | "plan.price_override"
  | "opening_balance.set" | "opening_balance.clear"
  | "legacy_balance_arrangement.create" | "legacy_balance_arrangement.cancel"
  /* (INV-LEGACY) علاجٌ بدأ قبل النظام: الاتفاق التاريخي وإبطاله. */
  | "legacy_treatment.create" | "legacy_treatment.void"
  | "legacy_document.create" | "legacy_document.correct"
  | "fx.revalue"
  | "journal.manual"
  | "accounting.trial_balance.check" | "accounting.trial_balance.imbalance"
  | "settings.update"
  /* إعدادات المركز المركزية — فعلٌ مستقلّ عن "settings.update" المُثقَل بمسارات
     المختبرات ومحاسبتها، ومعه entity="clinic_setting" فيصير التمييز مزدوجًا. */
  | "clinic_settings.update" | "clinic_settings.reset"
  | "clinic_settings.secret.replace" | "clinic_settings.secret.remove"
  | "user.create" | "user.update" | "user.disable"
  | "doctor.permissions.update" | "user.finance-permissions.update" | "staff.permissions.update" | "doctor.commission.update"
  /* (COMM-DETAIL-1) نسبة خاصة بحالة/خطة لطبيب — تعيين أو إلغاء بصفٍّ جديد مسبَّب. */
  | "commission.case_override.set" | "commission.case_override.void"
  | "backup.download" | "export.download"
  | "document.print"
  | "document.reprint"
  | "chart.record" | "perio.record" | "visit.sign" | "visit.addendum"
  /* (LIVE-3) حركات الطابور: من نادى، أعاد النداء، أجلس، أعاد للانتظار، أنهى التشغيل. */
  | "visit.call" | "visit.call_again" | "visit.seat" | "visit.return_to_waiting" | "visit.finish"
  /* (CHAIR-1) إقرار الجاهزية للكرسي، وتجاوز الطوارئ بسببٍ مكتوب، وتأجيل الدفع عند الشبّاك. */
  | "visit.clear" | "visit.clearance_bypass" | "visit.payment_deferred"
  | "visit.reception_handoff_completed"
  | "document.upload" | "document.remove"
  /* (P3-6) مرفق سند صرف — صورة إيصال أو فاتورة مورّد. */
  | "expense.attachment"
  | "document.upload.rejected_signature"
  | "ceph.create" | "ceph.update" | "ceph.complete" | "ceph.discard"
  | "inventory.item" | "inventory.move"
  | "lab.create" | "lab.update" | "lab.delete"
  | "lab_order.cancel" | "lab_order.delete" | "lab_order.shade" | "lab_order.clinical" | "lab_order.accounting"
  | "lab_order.custody_handoff" | "lab_order.responsibility_assign" | "lab_order.responsibility_handover"
  | "lab_order.contact_attempt" | "lab_order.appointment_link" | "lab_order.daily_piece_audit" | "lab_order.exception_resolve"
  | "lab.agreement.update"
  | "lab_service.create" | "lab_service.update" | "lab_service.delete" | "lab_service.deactivate" | "lab_services.seed"
  | "lab_pricing.create" | "lab_pricing.update" | "lab_pricing.delete"
  | "lab.accounting.update"
  | "portal.login" | "portal.confirm" | "portal.intake" | "portal.message"
  | "intake.staff"
  | "display.delay_notice"
  | "display.announcement.create" | "display.announcement.update" | "display.announcement.delete"
  | "display.announcement.reorder" | "display.announcement.migrate"
  | "ai.settings.update" | "ai.test" | "ai.suggest" | "ai.chat"
  | "ai.provider.save" | "ai.provider.delete" | "ai.providers.reorder" | "ai.provider.test"
  | "ai.confirmation.execute"
  | "diagnosis.create" | "ortho.book_next"
  /* (CASE-1) حالة تقويمٍ سابقة (قبل النظام)، وشدّةٌ سُجّلت (من التبويب أو داخل توقيع الزيارة). */
  | "ortho.baseline" | "ortho.adjustment" | "ortho.plan_link" | "ortho.billing_decision"
  | "ortho.case_create" | "visit.create"
  | "ortho.strategy_revision" | "ortho.assessment.append"
  | "service_material.set" | "service_material.remove" | "recall.contact" | "plan.installment_reminder"
  | "appointment.create" | "appointment.update" | "lab_order.create"
  /* تجاوز منع السعة — فعلٌ مستقلّ يُستخرج وحده: «كم مرّة تجاوزنا الشهر الماضي
     ومن فعل ولماذا» سؤالُ إدارةٍ لا يُجاب عليه إن اختلط التجاوز بالحجز العادي. */
  | "appointment.capacity_override" | "appointment.reschedule" | "planned_visit.rebook"
  /* (المرحلة ٤ب) إدارة كتالوج خدمات المواعيد وحجب الأطباء — أفعالٌ مستقلّة،
     فتُستخرج وحدها ولا تختلط بتغييرات الإعدادات ولا بحجز المواعيد. */
  | "appointment_service.create" | "appointment_service.update"
  | "appointment_service.activate" | "appointment_service.deactivate"
  | "provider_block.create" | "provider_block.cancel"
  | "waiting_list.add" | "waiting_list.offer" | "waiting_list.resolve"
  | "waiting_list.contact" | "waiting_list.update_preferences"
  | "waiting_list.priority_change" | "waiting_list.book"
  | "patient.delete" | "appointment.delete" | "visit.delete" | "expense.delete"
  | "expense.void"
  /* (P0-2) سداد الموردين: سعر صرف يخالف الإعدادات، ودفعة مقدمة فوق الرصيد، وتسجيل التزام. */
  | "expense.rate_override" | "expense.prepayment" | "payable.create"
  // ── من مستودع الوكيل الآخر: بوابة التسعير، نسب الإهلاك، الوصفات، النسخة الكاملة ──
  | "services.price_batch" | "services.provisional"
  | "material_rate.set" | "material_rate.clear"
  | "radiology.create"
  | "prescription.create" | "prescription.void"
  | "referral.create" | "referral.complete" | "referral.cancel"
  /* (REF-1) خطوات الإحالة الداخلية. */
  | "referral.accept" | "referral.decline" | "referral.schedule" | "referral.return"
  /* (REF-2) خطوات النظام: الوصول، والتقدّم بالتوقيع، وعودة الإحالة لانتظار الحجز. */
  | "referral.arrive" | "referral.progress" | "referral.unschedule"
  /* (CASE-MODEL-1) الحالات التخصصية وقائمة المشاكل وترتيب بنود الخطة واعتمادياتها. */
  | "case.create" | "case.status" | "case.responsibility_change" | "problem.create" | "problem.status"
  | "plan.item_case" | "plan.dependency_add" | "plan.dependency_remove" | "plan.dependency_override"
  | "plan.item_add" | "plan.item_update" | "plan.item_remove"
  /* (PAT-4) العائلات والضامن — معلومةٌ لا مال. */
  /* (ENDO-2) علاج العصب: فتح النوبة، حفظ سجل زيارة، ملحق، تغيير الحالة، قرار التاج. */
  | "endo.open" | "endo.visit_save" | "endo.addendum" | "endo.status" | "endo.crown"
  | "family.create" | "family.link" | "family.unlink" | "family.guarantor" | "family.rename"
  | "backup.full_download" | "backup.complete"
  /* إعادة الضبط: مسح البيانات التجريبية كلها — فعلٌ لا يتكرر إلا بقرار المالك. */
  | "system.reset"
  | "hr.staff.create" | "hr.staff.update" | "hr.staff.link_user" | "hr.staff.unlink_user"
  | "task.create" | "task.update" | "task.status" | "task.assign" | "task.visibility"
  | "task.comment" | "task.checklist" | "task.link" | "task.unlink"
  | "hr.contract.create" | "hr.contract.update" | "hr.contract.approve" | "hr.contract.terminate" | "hr.contract.addendum"
  | "hr.schedule.create" | "hr.schedule.update"
  | "hr.attendance.record" | "hr.attendance.correct" | "hr.attendance.overtime"
  | "hr.leave.request" | "hr.leave.decision" | "hr.leave.balance_adjust"
  | "hr.payroll.period.create" | "hr.payroll.calculate" | "hr.payroll.approve"
  | "hr.payroll.disburse" | "hr.payroll.close" | "hr.settings.update"
  | "insurance.company.create" | "insurance.company.update"
  | "insurance.approval.create" | "insurance.approval.void"
  | "insurance.payment.create" | "insurance.payment.refund"
  | "ortho.privacy.rule_create" | "ortho.privacy.rule_revoke" | "ortho.privacy.preset_apply"
  | "ortho.privacy.delegation_create" | "ortho.privacy.delegation_revoke" | "ortho.privacy.denied"
  | "ortho.adjustment.photo_upload" | "ortho.adjustment.photo_derive" | "ortho.adjustment.photo_update"
  | "ortho.adjustment.draft_create"
  | "ortho.adjustment.lock" | "ortho.adjustment.reopen"
  | "ortho.workspace.save" | "ortho.presentation.export"
  | "ortho.ai.aqlan_use"
  | "auth.canonical_login"
  | "booking_request.confirm"
  | "booking_request.reject"
  | "invoice.archive"
  | "invoice.restore"
  | "invoice.service_add"
  | "lab_order.prescription_updated"
  | "ortho.case_update"
  | "ortho.followup_coverage.append"
  | "planned_visit.reconcile"
  | "staff.account.create"
  | "staff.account.update"
  | "staff.capabilities.update"
  | "staff.owner.setup_token.issue"
  | "staff.owner.bind"
  | "owner.self_clinician_binding"
  | "owner.trash.move"
  | "owner.trash.restore"
  | "patient.numbering.studio_handoff"
  | "hr.onboarding.complete"
  | "hr.identity.reconcile"
  | "hr.staff.terminate"
  | "hr.staff.reactivate"
  | "user.access.suspend"
  | "user.access.unsuspend"
  | "visit.link";

export const AUDIT_LABEL: Record<AuditAction, string> = {
  "hr.staff.create": "إنشاء ملف موظف",
  "hr.staff.update": "تعديل ملف موظف",
  "hr.staff.link_user": "ربط ملف موظف بحساب دخول",
  "hr.staff.unlink_user": "فكّ ربط ملف موظف بحسابه",
  "task.create": "إنشاء مهمة",
  "task.update": "تعديل مهمة",
  "task.status": "تغيير حالة مهمة",
  "task.assign": "إسناد مهمة",
  "task.visibility": "تحويل مهمة خاصة إلى مشتركة",
  "task.comment": "تعليق على مهمة",
  "task.checklist": "بند في قائمة تحقق مهمة",
  "task.link": "ربط مهمة بسجل",
  "task.unlink": "فكّ ربط مهمة عن سجل",
  "hr.contract.create": "إنشاء مسودة عقد",
  "hr.contract.update": "تعديل عقد",
  "hr.contract.approve": "اعتماد عقد",
  "hr.contract.terminate": "إنهاء عقد",
  "hr.contract.addendum": "إصدار ملحق عقد",
  "hr.schedule.create": "إنشاء جدول دوام",
  "hr.schedule.update": "تعديل جدول دوام",
  "hr.attendance.record": "تسجيل حضور وانصراف",
  "hr.attendance.correct": "تصحيح سجل حضور",
  "hr.attendance.overtime": "اعتماد ساعات إضافية",
  "hr.leave.request": "تقديم طلب إجازة",
  "hr.leave.decision": "قرار بشأن طلب إجازة",
  "hr.leave.balance_adjust": "تعديل رصيد إجازات",
  "hr.payroll.period.create": "إنشاء فترة مسير رواتب",
  "hr.payroll.calculate": "احتساب مسير رواتب",
  "hr.payroll.approve": "اعتماد مسير رواتب",
  "hr.payroll.disburse": "صرف مستحقات مسير",
  "hr.payroll.close": "إقفال فترة مسير رواتب",
  "hr.settings.update": "تحديث سياسات الموارد البشرية",
  "ortho.privacy.rule_create": "إضافة قاعدة خصوصية وصلاحيات تقويم",
  "ortho.privacy.rule_revoke": "إلغاء قاعدة خصوصية تقويم",
  "ortho.privacy.preset_apply": "تطبيق قالب صلاحيات تقويم",
  "ortho.privacy.delegation_create": "تفويض إدارة صلاحيات التقويم",
  "ortho.privacy.delegation_revoke": "إلغاء تفويض صلاحيات التقويم",
  "ortho.privacy.denied": "رفض وصول وفق قواعد خصوصية التقويم",
  "ortho.adjustment.photo_upload": "رفع صورة شدّة تقويم وربطها بالأرشيف",
  "ortho.adjustment.photo_derive": "حفظ نسخة صورة معدّلة مع إبقاء الأصل",
  "ortho.adjustment.photo_update": "تحديث بيانات صورة شدّة تقويم",
  "ortho.adjustment.draft_create": "إنشاء مسودة شدّة تقويم",
  "ortho.adjustment.lock": "اعتماد وقفل جلسة شدّة تقويم",
  "ortho.adjustment.reopen": "إعادة فتح جلسة شدّة تقويم مقفلة",
  "ortho.workspace.save": "حفظ ملف مساحة التقويم المتقدمة",
  "ortho.presentation.export": "تصدير أو طباعة عرض حالة تقويم",
  "ortho.ai.aqlan_use": "استخدام عقلان المساعد الذكي للتقويم",
  "accounting.trial_balance.check": "فحص يومي لتوازن الميزانية والقيود المحاسبية",
  "accounting.trial_balance.imbalance": "تنبيه فوري لعدم توازن في القيود المحاسبية أو ميزان المراجعة",
  "invoice.create": "إنشاء فاتورة",
  "invoice.cancel": "إلغاء فاتورة",
  "invoice.correct": "تصحيح فاتورة",
  "invoice.status": "تغيير حالة فاتورة يدويًّا",
  "insurance.company.create": "إضافة شركة تأمين",
  "insurance.company.update": "تعديل بيانات شركة تأمين",
  "insurance.approval.create": "تسجيل موافقة تأمين موثّقة",
  "insurance.approval.void": "إلغاء موافقة تأمين بعكس قيدها",
  "insurance.payment.create": "تحصيل دفعة من شركة تأمين",
  "insurance.payment.refund": "مرتجع دفعة إلى شركة تأمين",
  "payment.recover_installment": "استعادة تحصيل قسط معكوس على فاتورته الأصلية",
  "payment.attempt_retire": "إلغاء محاولة تحصيل ثبت أنها لم تُحفظ",
  "debt_repayment.create": "توزيع سداد دين قائم",
  "debt_repayment.revise": "مراجعة جدول سداد دين قائم",
  "debt_repayment.cancel": "إلغاء جدول سداد دون إلغاء الدين",
  "debt_repayment.collect": "تحصيل دفعة على دين مجدول",
  "payment.create": "سند قبض",
  "payment.refund": "استرداد",
  "payment.correct": "تصحيح سند قبض",
  "payment.idempotent_replay": "إعادة طلب مالي بمفتاح الإعادة",
  "expense.create": "سند صرف",
  "shift.open": "فتح وردية",
  "shift.close": "إغلاق وردية وجرد",
  "patient.create": "إضافة مريض",
  "patient.update": "تعديل بيانات مريض",
  "patient.number.change": "تعديل رقم ملف المريض",
  "lab.dispatch.grant": "منح طباعة إرسالية لمهمة",
  "lab.dispatch.revoke": "سحب طباعة إرسالية من مهمة",
  "patient.numbering.configure": "تعديل حد ترقيم الملفات الجديدة",
  "patient.merge": "دمج ملف مريض مكرر",
  "system.reset": "إعادة ضبط — مسح البيانات التجريبية",
  "patient.import": "استيراد مرضى من ملف",
  "reminder.auto": "جولة التذكير الآلي بواتساب",
  "messaging.channel.update": "تعديل إعدادات قناة مراسلة",
  "messaging.send": "إرسال رسالة عبر قناة خارجية",
  "patient.medical_history": "تحديث التاريخ الطبي للمريض",
  "patient.vitals": "تسجيل علامات حيوية",
  "patient.photo": "تغيير صورة المريض",
  "patient.contact_consent": "تسجيل موافقة تواصل للمريض",
  "legacy.import": "استيراد معالجات ودفعات النظام القديم",
  "visit.price_override": "سعر إجراء يخالف الدليل",
  "party.create": "إضافة جهة (طبيب/مورد/مختبر)",
  "party.update": "تعديل بيانات جهة",
  "service.create": "إضافة خدمة إلى الدليل",
  "service.update": "تعديل خدمة أو سعرها",
  "service.prices.batch": "تسعير الدليل دفعةً واحدة",
  "service.prices.provisional": "إكمال أسعار تقديرية للدليل",
  "plan.create": "إنشاء خطة علاج",
  "plan.create_v2": "إنشاء خطة علاج (رحلة موحَّدة)",
  "party_opening.create": "إدخال دَين سابق لمختبر/مورد (رصيد افتتاحي)",
  "party_opening.adjust": "تصحيح دَين سابق لمختبر/مورد",
  "party_advance.create": "إدخال رصيد مقدَّم سابق لدى مختبر/مورد",
  "party_advance.void": "إلغاء رصيد مقدَّم سابق لدى مختبر/مورد",
  "plan.price_override": "سعر بند خطة يخالف الدليل",
  "plan.installment": "تحصيل قسط",
  "plan.status": "تغيير حالة خطة",
  "plan.agreement_reconciliation": "تسوية أصل الاتفاق غير المفوتر مع حفظ مصادره",
  "plan.agreement_reconciliation_refused": "رفض محاولة تسوية الاتفاق دون إضافة دين",
  "plan.financial_approval": "اعتماد أصل الالتزام المالي",
  "plan.agreement_delta_amendment": "إضافة فرق ترقية علاج مؤرخ مع حفظ الأصل",
  "plan.approved_collection": "تحصيل من أصل اتفاق معتمد",
  "plan.consent": "موافقة على خطة علاج",
  "plan.proposal_contact": "متابعة عرض علاج مع المريض",
  "opening_balance.set": "إثبات رصيد افتتاحي",
  "opening_balance.clear": "حذف رصيد افتتاحي",
  "legacy_balance_arrangement.create": "ترتيب تحصيل رصيد سابق",
  "legacy_balance_arrangement.cancel": "إلغاء ترتيب تحصيل رصيد سابق",
  "legacy_document.create": "تسجيل اتفاق تاريخي متعدد البنود",
  "legacy_document.correct": "تصحيح اتفاق تاريخي متعدد البنود",
  "legacy_treatment.create": "تسجيل علاج بدأ قبل النظام (اتفاق تاريخي)",
  "legacy_treatment.void": "إبطال اتفاق علاج بدأ قبل النظام",
  "fx.revalue": "إعادة تقييم عملة",
  "journal.manual": "قيد يدوي",
  "settings.update": "تغيير إعداد",
  "clinic_settings.update": "تغيير إعداد مركزي",
  "clinic_settings.reset": "إعادة إعداد إلى الافتراضي",
  "clinic_settings.secret.replace": "استبدال سرّ إعداد",
  "clinic_settings.secret.remove": "إزالة سرّ إعداد",
  "user.create": "إنشاء مستخدم",
  "user.update": "تعديل مستخدم",
  "user.disable": "تعطيل مستخدم",
  "doctor.permissions.update": "تعديل صلاحيات الطبيب",
  "user.finance-permissions.update": "تعديل صلاحيات مالية لمستخدم",
  "doctor.commission.update": "تعديل نسبة/طريقة احتساب الطبيب",
  "commission.case_override.set": "تعيين نسبة عمولة خاصة بحالة",
  "commission.case_override.void": "إلغاء نسبة عمولة خاصة بحالة",
  "backup.download": "تنزيل نسخة احتياطية",
  "export.download": "تصدير بيانات",
  "document.print": "تسجيل طلب طباعة مستند",
  "document.reprint": "إعادة طباعة مستند",
  "chart.record": "تثبيت حالة سن",
  "perio.record": "حفظ قياسات اللثة",
  "visit.sign": "توقيع زيارة",
  "visit.addendum": "ملحق على زيارة",
  "visit.call": "نداء مريض إلى كرسي",
  "visit.call_again": "إعادة النداء",
  "visit.seat": "إجلاس مريض على الكرسي",
  "visit.return_to_waiting": "إعادة مريض إلى الانتظار",
  "visit.finish": "إنهاء تشغيل الزيارة",
  "visit.clear": "إقرار جاهزية المريض للكرسي",
  "visit.clearance_bypass": "إدخال طوارئ قبل إقرار الجاهزية",
  "visit.payment_deferred": "تأجيل الدفع عند الشبّاك",
  "visit.reception_handoff_completed": "إنهاء متابعة الاستقبال للزيارة — دون إثبات سداد",
  "document.upload": "رفع مستند",
  "expense.attachment": "إرفاق إيصال بسند صرف",
  "document.upload.rejected_signature": "رفع مرفوض — بصمة المحتوى لا تطابق النوع",
  "document.remove": "إخفاء مستند",
  "ceph.create": "فتح تحليل سيفالومتري",
  "ceph.update": "تحديث تحليل سيفالومتري",
  "ceph.complete": "اعتماد تحليل سيفالومتري",
  "ceph.discard": "رفض مسودة سيفالومتري",
  "inventory.item": "إدارة بند مخزون",
  "inventory.move": "حركة مخزون",
  "lab.create": "إضافة مختبر جديد",
  "lab.update": "تعديل بيانات مختبر",
  "lab.delete": "حذف/تعطيل مختبر",
  "lab_order.cancel": "إلغاء إرسالية مختبر",
  "lab_order.delete": "حذف أمر مختبر نهائيًا",
  "lab_service.create": "إضافة خدمة مختبر",
  "lab_service.update": "تعديل خدمة مختبر",
  "lab_service.delete": "حذف خدمة مختبر",
  "lab_service.deactivate": "تعطيل خدمة مختبر",
  "lab_services.seed": "بذر دليل خدمات المختبر",
  "lab_pricing.create": "إضافة قاعدة تسعير مختبر",
  "lab_pricing.update": "تعديل قاعدة تسعير مختبر",
  "lab_pricing.delete": "حذف قاعدة تسعير مختبر",
  "lab_order.accounting": "تصحيح الربط المالي لإرسالية المعمل",
  "lab_order.clinical": "تصحيح بيانات إرسالية المعمل",
  "lab_order.shade": "تعديل ألوان إرسالية المعمل",
  "lab.accounting.update": "تعديل الربط المحاسبي لمختبر",
  "lab_order.custody_handoff": "توثيق حركة حيازة قطعة معمل",
  "lab_order.responsibility_assign": "تعيين مسؤولي طلب المعمل",
  "lab_order.responsibility_handover": "تحويل مسؤولية متابعة المعمل",
  "lab_order.contact_attempt": "توثيق محاولة تواصل لعمل معمل",
  "lab_order.appointment_link": "ربط وحجز موعد مرتبط بأمر معمل",
  "lab_order.daily_piece_audit": "مطابقة يومية لقطع المعامل في الأدراج",
  "lab_order.exception_resolve": "إغلاق استثناء تشغيلي في المعمل",
  "lab.agreement.update": "تحديث اتفاقية وشروط مختبر",
  "portal.login": "دخول مريض إلى البوابة",
  "portal.confirm": "تأكيد حضور موعد (بوابة)",
  "portal.intake": "استمارة صحية من البوابة",
  "intake.staff": "استمارة صحية دوّنها الطاقم",
  "portal.message": "رسالة من بوابة المريض",
  "display.delay_notice": "تشغيل/إيقاف رسالة الاعتذار على شاشة الصالة",
  "display.announcement.create": "إضافة إعلان لشاشة الصالة",
  "display.announcement.update": "تعديل إعلان شاشة الصالة",
  "display.announcement.delete": "حذف إعلان شاشة الصالة",
  "display.announcement.reorder": "ترتيب إعلانات شاشة الصالة",
  "display.announcement.migrate": "ترحيل إعلانات الصالة القديمة إلى السجلات",
  "ai.settings.update": "تغيير إعدادات الذكاء الاصطناعي",
  "ai.test": "اختبار اتصال الذكاء الاصطناعي",
  "ai.suggest": "اقتراح من الذكاء الاصطناعي (غير معتمد)",
  "ai.chat": "محادثة مع المساعد الذكي",
  "ai.provider.save": "حفظ مزود ذكاء اصطناعي",
  "ai.provider.delete": "حذف مزود ذكاء اصطناعي",
  "ai.providers.reorder": "إعادة ترتيب أولويات مزودي الذكاء الاصطناعي",
  "ai.provider.test": "اختبار مزود ذكاء اصطناعي",
  "ai.confirmation.execute": "تنفيذ إجراء مؤكد عبر المساعد الذكي",
  "patient.delete": "حذف ملف مريض نهائيًا بكل سجلاته",
  "appointment.delete": "حذف موعد",
  "visit.delete": "حذف زيارة",
  "expense.delete": "حذف سند صرف",
  "expense.void": "إبطال سند صرف بقيد معاكس",
  "expense.rate_override": "سند صرف بسعر صرف يخالف الإعدادات",
  "expense.prepayment": "دفعة مقدمة فوق رصيد مورد/مختبر",
  "payable.create": "تسجيل التزام لجهة (فاتورة مورد/مختبر)",
  "services.price_batch": "تسعير دفعة واحدة",
  "services.provisional": "ملء أسعار تخمينية موسومة",
  "material_rate.set": "تحديد نسبة إهلاك مواد",
  "material_rate.clear": "محو نسبة إهلاك مواد",
  "radiology.create": "إصدار طلب أشعة",
  "prescription.create": "إصدار وصفة موثّقة",
  "prescription.void": "إبطال وصفة بسببها",
  "referral.create": "إحالة مريض إلى أخصائي",
  "referral.complete": "إغلاق إحالة بنتيجتها",
  "referral.cancel": "إلغاء إحالة بسببها",
  "referral.accept": "قبول إحالة داخلية",
  "referral.decline": "الاعتذار عن إحالة داخلية بسببه",
  "referral.schedule": "حجز موعد إحالة داخلية",
  "referral.return": "اطّلاع المحيل على نتيجة الإحالة",
  "referral.arrive": "وصول مريض الإحالة الداخلية",
  "referral.progress": "بدء علاج الإحالة الداخلية بتوقيع زيارتها",
  "referral.unschedule": "عودة الإحالة لانتظار الحجز (أُلغي موعدها أو لم يحضر)",
  "case.create": "فتح حالة تخصصية",
  "case.status": "تغيير حالة تخصصية",
  "problem.create": "تسجيل مشكلة في قائمة المشاكل",
  "problem.status": "تغيير حالة مشكلة",
  "endo.open": "فتح نوبة علاج جذور",
  "endo.visit_save": "حفظ سجل زيارة علاج جذور",
  "endo.addendum": "ملحق على سجل علاج جذور موقَّع",
  "endo.status": "تغيير حالة علاج جذور",
  "endo.crown": "قرار التاج بعد علاج الجذور",
  "plan.item_case": "ربط بند خطة بحالة أو تغيير أولويته",
  "plan.item_add": "إضافة بند إلى خطة علاج",
  "plan.item_update": "تعديل بند خطة علاج",
  "plan.item_remove": "حذف بند من خطة علاج",
  "plan.dependency_add": "إضافة اعتماد بين بندين",
  "plan.dependency_remove": "إزالة اعتماد بين بندين",
  "plan.dependency_override": "متابعة بندٍ قبل اكتمال ما يتطلبه (بسبب)",
  "family.create": "إنشاء عائلة",
  "family.link": "ربط مريض بعائلة أو تغيير صلته",
  "family.unlink": "فكّ مريض من عائلته",
  "family.guarantor": "تعيين ضامن العائلة أو تغييره",
  "family.rename": "تعديل اسم العائلة أو ملاحظتها",
  "backup.full_download": "تنزيل نسخة كاملة (بيانات وأشعّة)",
  "backup.complete": "اكتمال بثّ نسخة كاملة",
  "diagnosis.create": "فتح نسخة تشخيص",
  "ortho.book_next": "حجز جلسة التقويم القادمة",
  "ortho.baseline": "تسجيل حالة تقويم سابقة (قبل النظام)",
  "ortho.case_create": "فتح حالة تقويم",
  "ortho.strategy_revision": "توثيق مراجعة خطة الحالة التقويمية",
  "ortho.assessment.append": "حفظ مراجعة تقييم وقياسات الحالة التقويمية",
  "visit.create": "فتح زيارة اليوم",
  "service_material.set": "ربط خدمة بمادة استهلاك",
  "service_material.remove": "إزالة ربط خدمة بمادة",
  "recall.contact": "متابعة مريض (موعد فائت أو انقطاع)",
  "plan.installment_reminder": "تنبيه مريض بقسط مستحق",
  "ortho.adjustment": "تسجيل شدّة تقويم",
  "ortho.plan_link": "ربط حالة التقويم باتفاقها المالي",
  "ortho.billing_decision": "قرار فوترة شدّة خارج العقد",
  "appointment.create": "حجز موعد",
  "appointment.capacity_override": "تجاوز منع السعة",
  "appointment.reschedule": "نقل موعد",
  "planned_visit.rebook": "إعادة حجز جلسة مخطَّطة",
  "appointment_service.create": "إنشاء خدمة موعد",
  "appointment_service.update": "تعديل خدمة موعد",
  "appointment_service.activate": "تفعيل خدمة موعد",
  "appointment_service.deactivate": "تعطيل خدمة موعد",
  "waiting_list.add": "إضافة إلى قائمة الانتظار",
  "waiting_list.contact": "تسجيل محاولة اتصال بمنتظِر",
  "waiting_list.update_preferences": "تعديل تفضيلات انتظار",
  "waiting_list.priority_change": "تغيير أولوية منتظِر",
  "waiting_list.book": "تحويل انتظار إلى موعد",
  "waiting_list.offer": "نداء منتظِر على مكانٍ شاغر",
  "waiting_list.resolve": "إغلاق انتظار",
  "provider_block.create": "حجب وقت طبيب",
  "provider_block.cancel": "إلغاء حجب طبيب",
  "appointment.update": "تعديل حالة موعد",
  "lab_order.create": "إنشاء أمر معمل",
  "staff.permissions.update": "تعديل صلاحيات الطاقم",
  "case.responsibility_change": "تغيير الطبيب المسؤول عن الحالة",
  "invoice.archive": "أرشفة فاتورة دون تغيير الحساب",
  "invoice.restore": "استرجاع فاتورة من الأرشيف",
  "invoice.service_add": "إضافة خدمة بمستند مرتبط",
  "auth.canonical_login": "تسجيل دخول موظف (الهوية الموحّدة)",
  "staff.capabilities.update": "تعديل صلاحيات موظف",
  "staff.owner.setup_token.issue": "إصدار رمز إعداد حساب المالك",
  "staff.owner.bind": "اعتماد وربط حساب المالك",
  "owner.self_clinician_binding": "ربط حساب المالك المحمي بجهة طبيب وملف موارد بشرية",
  "owner.trash.move": "نقل سجل إلى سلة محذوفات المالك (مهلة 30 يومًا)",
  "owner.trash.restore": "استعادة سجل من سلة محذوفات المالك بمعرّفه الأصلي",
  "patient.numbering.studio_handoff": "اعتماد تسليم ترقيم Studio إلى قاعدة الإصدار",
  "hr.onboarding.complete": "إتمام التسجيل والربط الموحّد لموظف/طبيب",
  "hr.identity.reconcile": "اعتماد تسوية ربط هوية الطاقم",
  "hr.staff.terminate": "تسجيل إنهاء خدمة موظف/طبيب",
  "hr.staff.reactivate": "إعادة تفعيل خدمة موظف/طبيب بقرار مخوّل",
  "user.access.suspend": "تعليق دخول حساب مستخدم أمنيًا",
  "user.access.unsuspend": "رفع تعليق الدخول الأمني عن حساب مستخدم",
  "staff.account.create": "إنشاء حساب دخول موحّد لموظف/طبيب بعد الختم (B2)",
  "staff.account.update": "تعديل حساب موظف (تفعيل/إيقاف/اسم/دور/ربط طبيب/كلمة مرور مؤقتة)",
  "lab_order.prescription_updated": "تحديث مواصفات إرسالية المختبر",
  "ortho.case_update": "تحديث مرحلة أو مثبت أو إقفال حالة تقويم",
  "visit.link": "ربط زيارة بملف مريض",
  "ortho.followup_coverage.append": "اعتماد نطاق المتابعات الروتينية للتقويم",
  "booking_request.confirm": "تأكيد طلب حجز إلكتروني",
  "booking_request.reject": "رفض طلب حجز إلكتروني",
  "planned_visit.reconcile": "تسوية جلسة مخطَّطة أُنجز عملها",
};

/**
 * الأفعال التي تستحق **انتباهًا** عند المراجعة.
 *
 * ليست «مشبوهة» — هي التي يُسأل عنها أولًا حين يُراجَع شهر. وتمييزها في الشاشة يوفّر
 * على المالك قراءة ألف سطر ليصل إلى العشرة التي تهمّه.
 */
export const SENSITIVE_ACTIONS: AuditAction[] = [
  "appointment.capacity_override",
  "appointment_service.create", "appointment_service.update",
  "appointment_service.activate", "appointment_service.deactivate",
  "system.reset",
  "patient.import", "legacy.import",
  "invoice.cancel", "invoice.correct", "invoice.status", "plan.status",
  "party_opening.create", "party_opening.adjust", "party_advance.create", "party_advance.void", "payment.refund", "payment.correct", "expense.void", "expense.rate_override", "expense.prepayment", "opening_balance.set", "opening_balance.clear",
  "legacy_treatment.create", "legacy_treatment.void",
  "journal.manual", "fx.revalue", "settings.update", "user.create", "user.update",
  "clinic_settings.update", "clinic_settings.reset",
  "clinic_settings.secret.replace", "clinic_settings.secret.remove",
  "user.disable", "doctor.permissions.update", "user.finance-permissions.update", "staff.permissions.update", "doctor.commission.update",
  "commission.case_override.set", "commission.case_override.void",
  "backup.download", "export.download", "document.reprint",
  "visit.addendum", "visit.clearance_bypass", "ai.settings.update", "ai.provider.save", "ai.provider.delete",
  "insurance.approval.void", "insurance.payment.refund",
  "ortho.privacy.rule_create", "ortho.privacy.rule_revoke", "ortho.privacy.preset_apply",
  "ortho.privacy.delegation_create", "ortho.privacy.delegation_revoke", "ortho.privacy.denied",
  "ortho.adjustment.reopen", "ortho.presentation.export", "ortho.ai.aqlan_use",
  "case.responsibility_change",
  "invoice.archive",
  "invoice.restore",
  "invoice.service_add",
  "staff.account.create",
  "staff.account.update",
  "staff.capabilities.update",
  "staff.owner.setup_token.issue",
  "staff.owner.bind",
  "owner.self_clinician_binding",
  "owner.trash.move",
  "owner.trash.restore",
  "patient.numbering.studio_handoff",
  "hr.onboarding.complete",
  "hr.identity.reconcile",
  "hr.staff.terminate",
  "hr.staff.reactivate",
  "user.access.suspend",
  "user.access.unsuspend",
];

export function isSensitive(action: AuditAction): boolean {
  return SENSITIVE_ACTIONS.includes(action);
}

export interface AuditEntry {
  id: number;
  action: AuditAction;
  /** نوع الكيان ورقمه: `invoice/42` — فيُعرف على ماذا وقع الفعل. */
  entity: string | null;
  entityId: string | null;
  /** وصفٌ عربي جاهز للقراءة: السجل يُقرأ في لحظة توتّر لا في وقت فراغ. */
  summary: string;
  /** ما تغيّر — بلا أسرار ولا بيانات حسّاسة. */
  details: Record<string, unknown> | null;
  actor: string;
  actorRole: string | null;
  createdAt: string;
  /** (P3-5) عنوان الجهاز — خلف وسيطٍ موثوق وحده؛ null لما قبله أو بلا وسيط. */
  sourceIp?: string | null;
  /** (P3-5) المتصفح/الجهاز كما أعلن نفسه. */
  userAgent?: string | null;
}

/**
 * ينظّف التفاصيل قبل الحفظ.
 *
 * السجل يُقرأ ويُصدَّر ويُطبع، فما يدخله يخرج منه. وكلمة سرّ أو رمز جلسة يتسرّب إلى
 * سطر تدقيق يبقى فيه إلى الأبد — والسجل نفسه لا يُحذف منه شيء، فلا سبيل لسحبه.
 */
const SECRET_KEYS = /pass|secret|token|hash|كلمة|سر|رمز/i;

export function sanitizeDetails(
  input: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!input) return null;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SECRET_KEYS.test(key)) continue;
    if (value === undefined) continue;
    if (typeof value === "string" && value.length > 300) {
      clean[key] = `${value.slice(0, 300)}…`;
      continue;
    }
    clean[key] = value;
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/** وصفٌ مختصر لسطر التدقيق — يُبنى مرة ويُخزَّن، فلا يتغيّر معناه بتغيّر الكود. */
export function describeAudit(
  action: AuditAction,
  entityLabel?: string | null,
): string {
  const base = AUDIT_LABEL[action];
  return entityLabel ? `${base} — ${entityLabel}` : base;
}

