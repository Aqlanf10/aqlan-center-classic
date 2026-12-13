'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IDENTITY_ACTION_LABEL, IDENTITY_REASON_LABEL, type IdentityPreview } from '@/lib/hr-identity-preview-shared';
import type { PersonIdentityPlan } from '@/lib/hr-person-identity-plan';
import type { PersonIdentityReceipt } from '@/lib/hr-person-identity';

function makeReconcileRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rec-${crypto.randomUUID()}`;
  }
  return `rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Read-only identity preview + explicitly gated, audited reconciliation workflow. */
export function HrIdentityPreviewPanel() {
  const [preview, setPreview] = useState<IdentityPreview | null>(null);
  const [userIds, setUserIds] = useState<number[]>([]), [partyIds, setPartyIds] = useState<number[]>([]);
  const [staffId, setStaffId] = useState(''), [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');

  // Separate audited reconciliation state (never runs on mount; requires explicit permission + reason + plan approval)
  const [recStaffId, setRecStaffId] = useState('');
  const [recFullName, setRecFullName] = useState('');
  const [recUserIds, setRecUserIds] = useState<number[]>([]);
  const [recPartyId, setRecPartyId] = useState('');
  const [recReason, setRecReason] = useState('');
  const [recSourceRef, setRecSourceRef] = useState('manual-hr-reconcile');
  const [recConfirmedSamePerson, setRecConfirmedSamePerson] = useState(false);
  const [recPlan, setRecPlan] = useState<PersonIdentityPlan | null>(null);
  const [recConfirmedPlan, setRecConfirmedPlan] = useState(false);
  const [recBusy, setRecBusy] = useState(false);
  const [recError, setRecError] = useState('');
  const [recReceipt, setRecReceipt] = useState<PersonIdentityReceipt | null>(null);
  const recRequestIdRef = useRef<string>(makeReconcileRequestId());

  const controller = useRef<AbortController | null>(null), generation = useRef(0);
  const requestPreview = useCallback(async (body?: unknown) => {
    const ticket = ++generation.current;
    controller.current?.abort();
    const current = new AbortController(); controller.current = current;
    setBusy(true); setError(''); setPreview(null);
    if (!body) { setUserIds([]); setPartyIds([]); setStaffId(''); setConfirmed(false); }
    try {
      const response = await fetch('/api/hr/identity-preview', { cache: 'no-store', signal: current.signal,
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? 'تعذّر تحميل المعاينة.');
      if (ticket === generation.current && !current.signal.aborted) setPreview(result as IdentityPreview);
    } catch (failure) {
      if (ticket === generation.current && !current.signal.aborted) setError(failure instanceof Error ? failure.message : 'تعذّر تحميل المعاينة.');
    } finally { if (ticket === generation.current && !current.signal.aborted) setBusy(false); }
  }, []);
  const read = (review = false) => requestPreview(review ? { sourceDigest: preview?.sourceDigest,
    decisions: [{ userIds, partyIds, staffId: staffId ? Number(staffId) : null, confirmedSamePerson: confirmed }] } : undefined);
  const cancelRead = useCallback(() => { generation.current++; controller.current?.abort(); }, []);
  useEffect(() => {
    void requestPreview();
    return cancelRead;
  }, [requestPreview, cancelRead]);
  const toggle = (values: number[], id: number) => values.includes(id) ? values.filter(value => value !== id) : [...values, id];

  const gapReport = useMemo(() => {
    if (!preview) return null;
    const activeAccountLinks = (preview.sources.accountLinks ?? []).filter((l) => !l.closed);
    const activePartyLinks = (preview.sources.partyLinks ?? []).filter((l) => !l.closed);

    const accountsWithoutStaff = preview.sources.accounts.filter((acc) => {
      const viaTable = activeAccountLinks.some((l) => l.userId === acc.id);
      const viaLegacy = preview.sources.staff.some((s) => s.userId === acc.id);
      return !viaTable && !viaLegacy;
    });

    const internalParties = preview.sources.parties.filter((p) => p.kind === 'doctor' || p.kind === 'employee');
    const partiesWithoutStaff = internalParties.filter((p) => {
      const viaTable = activePartyLinks.some((l) => l.partyId === p.id);
      const viaContract = preview.sources.contracts.some((c) => c.partyId === p.id);
      const viaPayroll = preview.sources.payrollLinks.some((pl) => pl.partyId === p.id);
      const viaLinkedAccount = preview.sources.accounts.some(
        (acc) =>
          acc.partyId === p.id
          && (activeAccountLinks.some((l) => l.userId === acc.id)
            || preview.sources.staff.some((s) => s.userId === acc.id)),
      );
      return !viaTable && !viaContract && !viaPayroll && !viaLinkedAccount;
    });

    const staffMissingLinks = preview.sources.staff.flatMap((s) => {
      const linkedAccountIds = new Set<number>();
      if (s.userId) linkedAccountIds.add(s.userId);
      for (const l of activeAccountLinks) {
        if (l.staffId === s.id) linkedAccountIds.add(l.userId);
      }
      const partySources: string[] = [];
      for (const l of activePartyLinks) {
        if (l.staffId === s.id) partySources.push(`جدول الروابط ← جهة #${l.partyId}`);
      }
      for (const c of preview.sources.contracts) {
        if (c.staffId === s.id && c.partyId) partySources.push(`العقد #${c.id} ← جهة #${c.partyId}`);
      }
      for (const pl of preview.sources.payrollLinks) {
        if (pl.staffId === s.id) partySources.push(`مسير رواتب ← جهة #${pl.partyId}`);
      }
      for (const uid of linkedAccountIds) {
        const acc = preview.sources.accounts.find((a) => a.id === uid);
        if (acc?.partyId) partySources.push(`حساب #${acc.id} ← جهة #${acc.partyId}`);
      }
      const missingAccount = linkedAccountIds.size === 0;
      const missingParty = partySources.length === 0;
      if (!missingAccount && !missingParty) return [];
      return [
        {
          staff: s,
          missingAccount,
          missingParty,
          accountSources:
            linkedAccountIds.size > 0
              ? [...linkedAccountIds].map((uid) =>
                  activeAccountLinks.some((l) => l.staffId === s.id && l.userId === uid)
                    ? `جدول الروابط ← حساب #${uid}`
                    : `حقل الملف القديم ← حساب #${uid}`,
                )
              : [],
          partySources,
        },
      ];
    });

    const conflicts = preview.candidates.filter((c) => c.action === 'conflict');
    return { accountsWithoutStaff, partiesWithoutStaff, staffMissingLinks, conflicts };
  }, [preview]);

  const invalidateReconcilePlan = () => {
    setRecPlan(null);
    setRecConfirmedPlan(false);
    setRecError('');
    recRequestIdRef.current = makeReconcileRequestId();
  };

  const requestReconcilePlan = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!preview) return;
    setRecBusy(true);
    setRecError('');
    setRecReceipt(null);
    try {
      const targetStaff = recStaffId
        ? preview.sources.staff.find((s) => s.id === Number(recStaffId)) ?? null
        : null;
      const decision = {
        key: targetStaff ? `staff:${targetStaff.id}` : `new:${recUserIds.join(',') || recPartyId || 'staff'}`,
        staffId: targetStaff ? targetStaff.id : null,
        expectedRevision: targetStaff?.identityRevision ?? 0,
        fullName: targetStaff ? null : recFullName.trim() || null,
        userIds: recUserIds,
        partyId: recPartyId ? Number(recPartyId) : null,
        confirmedSamePerson: recConfirmedSamePerson,
        reason: recReason.trim(),
        sourceRef: recSourceRef.trim() || 'manual-hr-reconcile',
        closeAccountLinkIds: [],
        closePartyLinkId: null,
      };
      const res = await fetch('/api/hr/identity-reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'plan',
          expectedSourceDigest: preview.sourceDigest,
          decisions: [decision],
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? 'تعذّر بناء خطة التسوية.');
      }
      setRecPlan(data.plan as PersonIdentityPlan);
      setRecConfirmedPlan(false);
    } catch (err) {
      setRecPlan(null);
      setRecError(err instanceof Error ? err.message : 'تعذّر بناء خطة التسوية.');
    } finally {
      setRecBusy(false);
    }
  };

  const applyReconcilePlan = async () => {
    if (!recPlan || !recConfirmedPlan) return;
    setRecBusy(true);
    setRecError('');
    try {
      const res = await fetch('/api/hr/identity-reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'apply',
          confirmedPlan: true,
          requestId: recRequestIdRef.current,
          plan: recPlan,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message ?? 'تعذّر تطبيق خطة التسوية.');
      }
      setRecReceipt(data.receipt as PersonIdentityReceipt);
      setRecPlan(null);
      setRecConfirmedPlan(false);
      await requestPreview();
    } catch (err) {
      setRecError(err instanceof Error ? err.message : 'تعذّر تطبيق خطة التسوية.');
    } finally {
      setRecBusy(false);
    }
  };

  return <section aria-labelledby="identity-preview-title" className="min-w-0 space-y-4" dir="rtl">
    <div className="rounded-2xl border border-navy-100 bg-white p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="identity-preview-title" className="text-lg font-bold text-navy-900">معاينة هوية الطاقم</h2>
        <button type="button" onClick={() => void read()} disabled={busy} className="rounded-lg border px-4 py-2 text-sm disabled:opacity-50">تحديث المصادر</button>
      </div>
      <p className="mt-3 text-sm leading-7 text-navy-700">معاينة للقراءة فقط. الحساب هو وسيلة الدخول، وملف الموظف هو هوية العمل، والجهة هي الطرف المالي. لا تتغير هنا ملفات أو روابط أو صلاحيات، ولا تُنشأ عقود أو مستحقات.</p>
      <p className="mt-2 text-sm leading-7 text-navy-700">تشابه الأسماء أو اشتراك الجهة لا يثبت أن الحسابات لشخص واحد. أعداد المصادر ليست عدد الموظفين. نسب العمولة وشروط الأجر غير معروضة في هذه المعاينة.</p>
    </div>
    {busy && <p role="status">جارٍ قراءة مصادر الهوية…</p>}
    {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-800">{error}</p>}
    {preview && <>
      <dl aria-label="نتائج المعاينة" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(Object.keys(IDENTITY_ACTION_LABEL) as Array<keyof typeof IDENTITY_ACTION_LABEL>).map(action => <div key={action} className="min-w-0 rounded-xl border bg-white p-4"><dt className="break-words text-sm">{IDENTITY_ACTION_LABEL[action]} <span dir="ltr">({action})</span></dt><dd className="mt-2 text-xl font-bold">{preview.counts[action]}</dd></div>)}
      </dl>

      {gapReport && (
        <div
          data-testid="identity-gap-summary"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2"
          aria-label="ملخص السجلات الناقصة وتعارضات الربط"
        >
          <div className="min-w-0 rounded-2xl border border-navy-100 bg-white p-4">
            <h3 className="text-sm font-bold text-navy-900">
              حسابات دخول بلا ملف HR ({gapReport.accountsWithoutStaff.length})
            </h3>
            {gapReport.accountsWithoutStaff.length === 0 ? (
              <p className="mt-2 text-xs text-navy-500">كل الحسابات مرتبطة بملف موارد بشرية.</p>
            ) : (
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto text-xs leading-6 text-navy-800">
                {gapReport.accountsWithoutStaff.map((a) => (
                  <li key={a.id} className="break-words rounded-lg bg-navy-50/60 px-2.5 py-1.5">
                    حساب #{a.id} — {a.label} <bdi>({a.role})</bdi>
                    {a.partyId ? ` · مصدر ربط جهة الحساب: users.party_id ← جهة #${a.partyId}` : ' · بلا جهة مرتبطة'}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-w-0 rounded-2xl border border-navy-100 bg-white p-4">
            <h3 className="text-sm font-bold text-navy-900">
              جهات أطباء/موظفين بلا ملف HR ({gapReport.partiesWithoutStaff.length})
            </h3>
            {gapReport.partiesWithoutStaff.length === 0 ? (
              <p className="mt-2 text-xs text-navy-500">لا توجد جهات داخلية منفصلة عن ملفات HR.</p>
            ) : (
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto text-xs leading-6 text-navy-800">
                {gapReport.partiesWithoutStaff.map((p) => (
                  <li key={p.id} className="break-words rounded-lg bg-navy-50/60 px-2.5 py-1.5">
                    جهة #{p.id} — {p.label} <bdi>({p.kind})</bdi>{!p.active ? ' · غير نشطة' : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-w-0 rounded-2xl border border-navy-100 bg-white p-4">
            <h3 className="text-sm font-bold text-navy-900">
              ملفات HR ينقصها حساب أو جهة ({gapReport.staffMissingLinks.length})
            </h3>
            {gapReport.staffMissingLinks.length === 0 ? (
              <p className="mt-2 text-xs text-navy-500">جميع ملفات HR مكتملة الروابط.</p>
            ) : (
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto text-xs leading-6 text-navy-800">
                {gapReport.staffMissingLinks.map(({ staff, missingAccount, missingParty, accountSources, partySources }) => (
                  <li key={staff.id} className="break-words rounded-lg bg-navy-50/60 px-2.5 py-1.5">
                    ملف HR #{staff.id} — {staff.label}:{' '}
                    {missingAccount ? 'بلا حساب دخول' : accountSources.join('، ')}
                    {' · '}
                    {missingParty ? 'بلا جهة مرتبطة' : partySources.join('، ')}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-w-0 rounded-2xl border border-navy-100 bg-white p-4">
            <h3 className="text-sm font-bold text-red-900">
              تعارضات الربط الفعلية ({gapReport.conflicts.length})
            </h3>
            {gapReport.conflicts.length === 0 ? (
              <p className="mt-2 text-xs text-navy-500">لا توجد تعارضات ربط فعلية في اللقطة الحالية.</p>
            ) : (
              <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto text-xs leading-6 text-red-900">
                {gapReport.conflicts.map((c) => (
                  <li key={c.key} className="break-words rounded-lg bg-red-50 px-2.5 py-1.5">
                    <strong dir="ltr">{c.key}</strong>:{' '}
                    {c.reasons.map((r) => IDENTITY_REASON_LABEL[r]).join(' — ')}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <details className="min-w-0 rounded-2xl border border-navy-100 bg-white p-4">
        <summary className="cursor-pointer font-bold">مراجعة شخص بمعرفات صريحة — مؤقتة</summary>
        <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); void read(true); }}>
          <p className="text-sm leading-7">اختر حسابات الشخص وجهته المثبتة وملف HR إن وجد. النتيجة اقتراح للمراجعة اللاحقة فقط، وتزول عند تحديث المصادر أو مغادرة الصفحة.</p>
          <fieldset disabled={busy} className="grid gap-4 md:grid-cols-2">
            <div className="min-w-0"><h3 className="mb-2 font-bold">الحسابات</h3><div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border p-3">
              {preview.sources.accounts.map(account => <label key={account.id} className="flex items-start gap-2 text-sm"><input type="checkbox" checked={userIds.includes(account.id)} onChange={() => { setUserIds(toggle(userIds, account.id)); setConfirmed(false); }} aria-label={`اختيار الحساب ${account.id}`} /><span className="break-words">حساب #{account.id} — {account.label} <bdi>({account.role})</bdi>{!account.active && ' — معطل'}</span></label>)}
              {!preview.sources.accounts.length && <p>لا توجد حسابات.</p>}
            </div></div>
            <div className="min-w-0"><h3 className="mb-2 font-bold">جهة طبيب أو موظف</h3><div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border p-3">
              {preview.sources.parties.filter(p => ['doctor','employee'].includes(p.kind)).map(party => <label key={party.id} className="flex items-start gap-2 text-sm"><input type="checkbox" checked={partyIds.includes(party.id)} onChange={() => { setPartyIds(toggle(partyIds, party.id)); setConfirmed(false); }} aria-label={`اختيار الجهة ${party.id}`} /><span className="break-words">جهة #{party.id} — {party.label} <bdi>({party.kind})</bdi>{!party.active && ' — غير نشطة'}</span></label>)}
              {!preview.sources.parties.some(p => ['doctor','employee'].includes(p.kind)) && <p>لا توجد جهات طبيب أو موظف.</p>}
            </div></div>
            <label className="min-w-0 space-y-2 text-sm"><span>ملف HR المقصود</span><select aria-label="ملف HR المقصود" value={staffId} onChange={event => { setStaffId(event.target.value); setConfirmed(false); }} className="block w-full rounded-lg border p-2"><option value="">لا يوجد ملف — اقتراح إنشاء هوية غير مكتملة</option>{preview.sources.staff.map(staff => <option key={staff.id} value={staff.id}>ملف #{staff.id} — {staff.label}</option>)}</select></label>
          </fieldset>
          <label className="flex items-start gap-2 text-sm leading-6"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy} /><span>أؤكد لهذه المعاينة فقط أن المعرفات المختارة تخص الشخص نفسه.</span></label>
          <button type="submit" disabled={busy || !confirmed || (!userIds.length && !partyIds.length && !staffId)} className="rounded-lg bg-navy-900 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">معاينة الاختيار دون حفظ</button>
        </form>
      </details>

      <details data-testid="identity-reconcile-section" className="min-w-0 rounded-2xl border border-navy-200 bg-white p-4">
        <summary className="cursor-pointer font-bold text-navy-900">
          تسوية واعتماد ربط سجل قائم (بصلاحية صريحة وسبب وموافقة على الخطة)
        </summary>
        <form className="mt-4 space-y-4 text-sm" onSubmit={event => { void requestReconcilePlan(event); }}>
          <p className="text-xs leading-6 text-navy-700">
            تبقى السجلات غير المحسومة بلا أي تعديل. يعيد الخادم التحقق من الصلاحيات وبصمة اللقطة عند الحفظ ويرفض المعاينة المتقادمة أو التعارضات مع تسجيل كل خطوة في سجل التدقيق.
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="min-w-0 space-y-1 text-xs font-semibold">
              <span>ملف HR القائم (أو إنشاء ملف هوية ناقص)</span>
              <select
                value={recStaffId}
                onChange={(e) => {
                  setRecStaffId(e.target.value);
                  invalidateReconcilePlan();
                }}
                className="block w-full rounded-lg border p-2 text-sm font-normal"
              >
                <option value="">إنشاء ملف HR جديد لسجل حساب/جهة قائم</option>
                {preview.sources.staff.map((s) => (
                  <option key={s.id} value={s.id}>
                    ملف #{s.id} — {s.label}
                  </option>
                ))}
              </select>
            </label>
            {!recStaffId && (
              <label className="min-w-0 space-y-1 text-xs font-semibold">
                <span>الاسم الكامل لملف HR الجديد *</span>
                <input
                  value={recFullName}
                  onChange={(e) => {
                    setRecFullName(e.target.value);
                    invalidateReconcilePlan();
                  }}
                  placeholder="الاسم الموثّق للموظف أو الطبيب"
                  className="block w-full rounded-lg border p-2 text-sm font-normal"
                />
              </label>
            )}
            <label className="min-w-0 space-y-1 text-xs font-semibold">
              <span>الجهة السريرية/المالية المقصودة (اختياري)</span>
              <select
                value={recPartyId}
                onChange={(e) => {
                  setRecPartyId(e.target.value);
                  invalidateReconcilePlan();
                }}
                className="block w-full rounded-lg border p-2 text-sm font-normal"
              >
                <option value="">بلا تغيير / بلا جهة</option>
                {preview.sources.parties
                  .filter((p) => p.kind === 'doctor' || p.kind === 'employee')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      جهة #{p.id} — {p.label} ({p.kind})
                    </option>
                  ))}
              </select>
            </label>
            <div className="min-w-0 space-y-1 text-xs font-semibold md:col-span-2">
              <span>الحسابات المرتبطة بالشخص نفسه (بالمعرّف الصريح)</span>
              <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg border p-2.5 font-normal">
                {preview.sources.accounts.map((acc) => (
                  <label key={acc.id} className="flex items-start gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={recUserIds.includes(acc.id)}
                      onChange={() => {
                        setRecUserIds(toggle(recUserIds, acc.id));
                        invalidateReconcilePlan();
                      }}
                    />
                    <span className="break-words">
                      حساب #{acc.id} — {acc.label} <bdi>({acc.role})</bdi>
                      {acc.partyId ? ` · users.party_id=#${acc.partyId}` : ''}
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <label className="min-w-0 space-y-1 text-xs font-semibold">
              <span>سبب التسوية الإلزامي (يُسجّل في التدقيق) *</span>
              <input
                value={recReason}
                onChange={(e) => {
                  setRecReason(e.target.value);
                  invalidateReconcilePlan();
                }}
                placeholder="مثال: تسوية ملف الطبيب القائم وربط حسابه وجهته بالمعرف"
                className="block w-full rounded-lg border p-2 text-sm font-normal"
              />
            </label>
            <label className="min-w-0 space-y-1 text-xs font-semibold">
              <span>مرجع المستند / التوثيق *</span>
              <input
                value={recSourceRef}
                onChange={(e) => {
                  setRecSourceRef(e.target.value);
                  invalidateReconcilePlan();
                }}
                dir="ltr"
                className="block w-full rounded-lg border p-2 text-sm font-normal"
              />
            </label>
          </div>
          <label className="flex items-start gap-2 text-xs leading-6">
            <input
              type="checkbox"
              checked={recConfirmedSamePerson}
              onChange={(e) => {
                setRecConfirmedSamePerson(e.target.checked);
                invalidateReconcilePlan();
              }}
            />
            <span>أؤكد أن المعرفات المختارة أعلاه تعود للشخص نفسه بموجب مستند موثّق.</span>
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              data-testid="reconcile-build-plan-btn"
              disabled={recBusy || !recConfirmedSamePerson || !recReason.trim()}
              className="rounded-lg border border-navy-900 bg-white px-4 py-2 text-xs font-bold text-navy-900 disabled:opacity-50"
            >
              {recBusy && !recPlan ? 'جارٍ فحص الخطة…' : 'بناء خطة التسوية للمراجعة'}
            </button>
          </div>
        </form>

        {recError && (
          <p role="alert" className="mt-3 rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-bold text-red-800">
            {recError}
          </p>
        )}

        {recPlan && (
          <div data-testid="reconcile-plan-box" className="mt-4 space-y-3 rounded-xl border border-emerald-300 bg-emerald-50/50 p-3.5 text-xs">
            <p className="font-bold text-navy-900">
              خطة التسوية الجاهزة للاعتماد — بصمة الخطة: <span dir="ltr" className="font-mono">{recPlan.planDigest.slice(0, 16)}</span>
            </p>
            <ul className="space-y-1 text-navy-800">
              {recPlan.steps.map((step) => (
                <li key={step.key} className="break-words">
                  الإجراء: <strong>{step.action}</strong> · ملف HR: {step.staffId ? `#${step.staffId}` : 'جديد'} · الحسابات:{' '}
                  {step.userIds.length ? step.userIds.map((u) => `#${u}`).join(', ') : '—'} · الجهة:{' '}
                  {step.partyId ? `#${step.partyId}` : '—'}
                </li>
              ))}
            </ul>
            <label className="flex items-start gap-2 font-bold text-emerald-950">
              <input
                type="checkbox"
                checked={recConfirmedPlan}
                onChange={(e) => setRecConfirmedPlan(e.target.checked)}
              />
              <span>أوافق صراحةً على تطبيق خطة التسوية أعلاه وتسجيلها في سجل التدقيق وترك السجلات الأخرى بلا تعديل.</span>
            </label>
            <button
              type="button"
              data-testid="reconcile-apply-btn"
              disabled={recBusy || !recConfirmedPlan}
              onClick={() => void applyReconcilePlan()}
              className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
            >
              {recBusy ? 'جارٍ التطبيق…' : 'تأكيد وتطبيق خطة التسوية المعتمدة'}
            </button>
          </div>
        )}

        {recReceipt && (
          <div data-testid="reconcile-receipt-box" className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950">
            ✓ تم تطبيق التسوية بنجاح — رقم التشغيل: <span dir="ltr" className="font-mono">{recReceipt.runId}</span>
          </div>
        )}
      </details>

      <div className="space-y-3" aria-label="مرشحو الهوية">
        {!preview.candidates.length && <p className="rounded-xl border bg-white p-4">لا توجد مصادر هوية للمراجعة.</p>}
        {preview.candidates.map(candidate => <article key={candidate.key} data-identity-key={candidate.key} className="min-w-0 space-y-3 rounded-2xl border border-navy-100 bg-white p-4">
          <h3 className="break-words font-bold">{IDENTITY_ACTION_LABEL[candidate.action]} <bdi>({candidate.action})</bdi>{candidate.explicit && ' — اختيار مؤقت'}</h3>
          <ul className="space-y-2 text-sm leading-6">
            {candidate.userIds.map(id => { const a = preview.sources.accounts.find(row => row.id === id); return <li key={`u:${id}`} className="break-words">حساب #{id}: {a?.label ?? 'مصدر مفقود'} {a && <bdi>({a.role})</bdi>}{a?.partyId && <span> — رابط الحساب المخزن إلى الجهة #{a.partyId}</span>}</li>; })}
            {candidate.staffIds.map(id => { const s = preview.sources.staff.find(row => row.id === id); return <li key={`s:${id}`} className="break-words">ملف HR #{id}: {s?.label ?? 'مصدر مفقود'}{s?.userId && <span> — رابط الملف المخزن إلى الحساب #{s.userId}</span>}</li>; })}
            {candidate.partyIds.map(id => { const p = preview.sources.parties.find(row => row.id === id); return <li key={`p:${id}`} className="break-words">جهة #{id}: {p?.label ?? (p ? 'نوع غير متوافق مع الموظفين' : 'مصدر مفقود')} {p && <bdi>({p.kind})</bdi>}</li>; })}
            {preview.sources.contracts.filter(c => candidate.staffIds.includes(c.staffId)).map(c => <li key={`c:${c.id}`} className="break-words">العقد #{c.id} — ملف #{c.staffId} — <bdi>{c.status}</bdi>{c.partyId && ` — جهة #${c.partyId}`}</li>)}
            {preview.sources.payrollLinks.filter(p => candidate.staffIds.includes(p.staffId)).map(p => <li key={`pay:${p.staffId}:${p.partyId}`} className="break-words">مرجع مسير سابق: ملف #{p.staffId} ← جهة #{p.partyId}</li>)}
          </ul>
          <ul className={`space-y-1 text-sm leading-6 ${candidate.action === 'conflict' ? 'text-red-800' : 'text-navy-700'}`}>{candidate.reasons.map(reason => <li key={reason}>{IDENTITY_REASON_LABEL[reason]}</li>)}</ul>
          {!!candidate.unknowns.length && <div className="rounded-lg bg-amber-50 p-3 text-sm leading-6"><p className="font-bold">بيانات ناقصة أو تحتاج توثيقًا</p><ul>{candidate.unknowns.map(reason => <li key={reason}>{IDENTITY_REASON_LABEL[reason]}</li>)}</ul></div>}
        </article>)}
      </div>
      <details className="rounded-xl border bg-white p-3 text-xs"><summary>بصمة مصادر المعاينة</summary><p className="mt-2 break-all" dir="ltr">{preview.sourceDigest}</p><p className="mt-2">لتمييز اللقطة فقط؛ ليست إذن تنفيذ أو خطة ترحيل معتمدة.</p></details>
    </>}
  </section>;
}
