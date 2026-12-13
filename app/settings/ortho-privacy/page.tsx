"use client";

import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { OrthoPrivacyPanel } from "@/components/orthocore/OrthoPrivacyPanel";
import { useSession } from "@/components/SessionProvider";
import type { UserRole } from "@/lib/orthocore/types";

export default function OrthoPrivacySettingsPage() {
  const session = useSession();
  const role: UserRole =
    session?.role === "admin"
      ? "admin"
      : session?.role === "doctor"
      ? "doctor"
      : session?.role === "assistant"
      ? "assistant"
      : "reception";

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PageHeader
          title="خصوصية وصلاحيات وحدة تقويم الأسنان"
          subtitle="التحكم الدقيق على مستوى الوحدة والتبويبات والحقول والعمليات، وضع الإدخال الأعمى، التفويض المقيّد، وسجل التدقيق."
        />
        <Link
          href="/settings"
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
        >
          ← العودة إلى الإعدادات
        </Link>
      </div>

      <OrthoPrivacyPanel lang="ar" role={role} />
    </div>
  );
}
