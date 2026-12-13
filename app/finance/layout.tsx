"use client";

import { usePathname } from "next/navigation";
import { useSession } from "@/components/SessionProvider";
import { CanonicalShifts } from "@/components/finance/CanonicalShifts";

/** The canonical shell admits /finance (shifts) and registered /finance/insurance* pages.
 * Never mount the legacy /finance page for a canonical session. */
export default function FinanceLayout({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const pathname = usePathname();
  return session?.canonical === true && pathname === "/finance"
    ? <CanonicalShifts key={session.username} username={session.username} />
    : children;
}
