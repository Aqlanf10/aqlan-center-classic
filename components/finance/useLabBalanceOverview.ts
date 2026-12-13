"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { LAB_BALANCE_VIEW, readLabBalanceOverview, type LabBalanceOverview, type LabBalanceReadState } from "@/lib/lab-balance-overview";

import { LabReadLifetime } from "@/lib/lab-read-lifetime";

type Owner = LabReadLifetime<LabBalanceOverview>;
type Snapshot = { owner: Owner; phase: "loading" | "ready" | "error"; data: LabBalanceOverview | null };

/** The page calls reload with its refresh workflow. A new principal creates a
 * new owner even for A → B → A; stale completions never recover old money. */
export function useLabBalanceOverview(authorityKey: string | null) {
  const owner = useMemo<Owner>(() => new LabReadLifetime<LabBalanceOverview>(authorityKey), [authorityKey]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useEffect(() => {
    owner.activate();
    return () => owner.retire();
  }, [owner]);
  const reload = useCallback(async () => {
    if (!owner.active || !owner.scope) return;
    const { controller, current } = owner.begin();
    setSnapshot({ owner, phase: "loading", data: null });
    try {
      const response = await fetch(`/api/finance/lab-reconciliation?view=${LAB_BALANCE_VIEW}`, { cache: "no-store", signal: controller.signal });
      if (!current()) return;
      if (!response.ok) throw new Error("Lab balances unavailable");
      const payload: unknown = await response.json();
      if (!current()) return;
      const data = readLabBalanceOverview(payload);
      owner.accept(data); setSnapshot({ owner, phase: "ready", data });
    } catch {
      if (current()) setSnapshot({ owner, phase: "error", data: null });
    }
  }, [owner]);
  let state: LabBalanceReadState = { phase: authorityKey ? "loading" : "unavailable", data: null };
  if (authorityKey && owner.active && snapshot?.owner === owner) {
    if (snapshot.phase === "ready" && snapshot.data && owner.snapshot === snapshot.data) state = { phase: "ready", data: snapshot.data };
    else if (snapshot.phase === "error") state = { phase: "error", data: null };
  }
  return { state, reload };
}
