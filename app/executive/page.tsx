"use client";
import { useCallback, useState } from "react";
import dynamic from "next/dynamic";
import { Icon, Logo, type IconName } from "@/components/Icon";
import { useClinicName } from "@/components/SettingsProvider";
import { useSession } from "@/components/SessionProvider";
import { isAdmin } from "@/lib/roles";
import { canDoctorViewClinicProfits } from "@/lib/doctor-permissions";
import { LeadershipOverview, type LeadershipSection } from "@/components/leadership/LeadershipOverview";
import { LeadershipOperationalOverview } from "@/components/leadership/LeadershipOperationalOverview";
import { LabBacklogOverview } from "@/components/leadership/LabBacklogOverview";
import { LeadershipReadAccessContext } from "@/components/leadership/useLeadershipRead";
import styles from "@/components/leadership/leadership.module.css";

const FinancialOverview = dynamic(
  () => import("@/components/leadership/ExecutiveFinancialOverview"),
  { loading: () => <p className={styles.sourceState} role="status">جارٍ فتح الملخص المالي…</p> },
);
const TrialBalanceCard = dynamic(
  () => import("@/components/leadership/LeadershipTrialBalanceCard"),
  { loading: () => null },
);
const Team = dynamic(
  () => import("@/components/leadership/LeadershipTeam").then((module) => module.LeadershipTeam),
  { loading: () => <p className={styles.sourceState} role="status">جارٍ فتح متابعة الفريق…</p> },
);

const sections: { id: LeadershipSection; label: string; icon: IconName }[] = [
  { id: "overview", label: "نظرة شاملة", icon: "crown" },
  { id: "reviews", label: "مراجعات اليوم", icon: "clock" },
  { id: "lab", label: "متابعة المعمل", icon: "flask" },
  { id: "team", label: "الفريق والمهام", icon: "briefcase" },
  { id: "finance", label: "المالية", icon: "wallet" },
];

/** Principal change unmounts every sensitive read, including legacy finance. No shared cross-request cache. */
export default function ExecutivePage() {
  const session = useSession();
  if (!session) {
    return (
      <main className={styles.workspace}>
        <p className={styles.error} role="alert">سجّل الدخول لفتح القيادة.</p>
      </main>
    );
  }
  if (session.canonical) {
    const access = new Set(session.capabilities ?? []);
    const financial = session.isOwner === true || session.role !== "reception" && access.has("reports.financial.view");
    const operational = session.isOwner === true || access.has("reports.operational.view");
    if (financial || operational) return <ExecutiveWorkspace key={session.username}
      financial={financial} operational={operational} allowManual={false} />;
    return <main className={styles.workspace}><p className={styles.error} role="alert">غرفة القيادة خارج صلاحيات هذا الحساب.</p></main>;
  }
  if (!isAdmin(session.role)) {
    return session.role === "doctor" && canDoctorViewClinicProfits(session.permissions, session.role) ? (
      <main className={styles.workspace}>
        <FinancialOverview standalone key={`${session.username}:${session.role}`} />
      </main>
    ) : (
      <main className={styles.workspace}>
        <div className={styles.panel}>
          <p className={styles.error} role="alert">غرفة القيادة للإدارة فقط.</p>
          <div className={styles.inlineLinks}>
            <a href="/">العودة إلى اليوم</a>
          </div>
        </div>
      </main>
    );
  }
  return <ExecutiveWorkspace key={`${session.username}:${session.role}`} />;
}

export function ExecutiveWorkspace({ financial = true, operational = true, allowManual = true }: {
  financial?: boolean; operational?: boolean; allowManual?: boolean;
} = {}) {
  const clinicName = useClinicName();
  const [accessDenied, setAccessDenied] = useState(false);
  const onForbidden = useCallback(() => setAccessDenied(true), []);
  const [section, setSection] = useState<LeadershipSection>(operational ? "overview" : "finance");
  const choose = (next: LeadershipSection) => {
    if (next === "finance" ? financial : operational) setSection(next);
  };

  if (accessDenied) {
    return (
      <main className={styles.workspace}>
        <div className={styles.panel}>
          <p className={styles.error} role="alert">
            انتهت الجلسة أو تغيّرت الصلاحية. أُخفيت بيانات القيادة. أعد تحميل الصفحة للتحقق.
          </p>
          <div className={styles.inlineLinks}>
            <a className={styles.headerLink} href="/executive">إعادة التحقق من الجلسة</a>
          </div>
        </div>
      </main>
    );
  }

  return (
    <LeadershipReadAccessContext.Provider value={onForbidden}>
      <main className={styles.workspace} data-testid="leadership-workspace">
        <header className={styles.heroBanner}>
          <div className={styles.heroIdentity}>
            <div className={styles.heroLogoWrap}>
              <Logo variant="white" className="h-8 w-8" />
            </div>
            <div className={styles.heroText}>
              <p className={styles.heroKicker}>
                <Icon name="crown" className="h-3.5 w-3.5" />
                <span>{clinicName}</span>
                <span aria-hidden="true">·</span>
                <span>لوحة الإدارة والقرار</span>
              </p>
              <h1 className={styles.heroTitle}>وحدة القيادة</h1>
              <p className={styles.heroSubtitle}>
                تشغيل العيادة والمتابعات والمالية، لكل مصدر نطاق واضح وسجل يمكن الرجوع إليه.
              </p>
            </div>
          </div>
          <div className={styles.heroActions}>
            <a className={styles.heroGhostLink} href="/reports">
              <Icon name="chart" className="h-4 w-4" />
              <span>مركز التقارير</span>
            </a>
            <a className={styles.heroActionButton} href="/reports/daily-clinic">
              <Icon name="clipboard" className="h-4 w-4" />
              <span>كشف إقفال اليوم</span>
            </a>
          </div>
        </header>

        <nav className={styles.sectionNav} aria-label="أقسام وحدة القيادة">
          {sections.filter(item => item.id === "finance" ? financial : operational).map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={section === item.id}
              onClick={() => choose(item.id)}
            >
              <Icon name={item.icon} className="h-4 w-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        {section === "overview" && <LeadershipOverview onSection={choose} />}
        {section === "reviews" && <LeadershipOperationalOverview />}
        {section === "lab" && <LabBacklogOverview />}
        {section === "team" && <Team />}
        {section === "finance" && (
          <div className={styles.stack}>
            <FinancialOverview />
            <TrialBalanceCard allowManual={allowManual} />
          </div>
        )}
      </main>
    </LeadershipReadAccessContext.Provider>
  );
}
