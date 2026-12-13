import { NextResponse } from "next/server";
import { findUserByUsername, myClinicalWork } from "@/lib/db";
import { requireSession } from "@/lib/session";
import { canonicalReferralRoute, readCanonicalMyReferrals } from "@/lib/canonical-referrals";


export const dynamic = "force-dynamic";

/**
 * (REF-1/REF-2) «عملي السريري»: المحالة إليّ، والتي أحلتُها ولم تعد، والتي عادت إليّ ولم أطّلع عليها،
 * ومرضاي اليوم مع سياق إحالتهم.
 */
export async function GET() {
  /* M2 slice 73: the clinician link's lists inside the patient scope; one owning snapshot. */
  const canonical = await canonicalReferralRoute(null, handle => readCanonicalMyReferrals(handle), "تعذّر تحميل الإحالات.");
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  if (session.role !== "doctor" && session.role !== "admin") {
    return NextResponse.json({ message: "قائمة الإحالات الشخصية للأطباء." }, { status: 403 });
  }
  const user = await findUserByUsername(session.username).catch(() => null);
  if (!user || !user.isActive) return NextResponse.json({ message: "الحساب غير نشط." }, { status: 403 });
  if (!user.partyId) return NextResponse.json({ toMe: [], sentOpen: [], returnedToMe: [], today: [] });
  try {
    return NextResponse.json(await myClinicalWork(user.partyId));
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل الإحالات." }, { status: 500 });
  }
}
