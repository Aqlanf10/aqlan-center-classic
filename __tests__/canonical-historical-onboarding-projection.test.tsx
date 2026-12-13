import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LegacyHistory } from "../components/LegacyHistory";
import { HistoricalDocuments } from "../components/HistoricalDocuments";
import { readLegacyClinicalAgreements } from "../components/legacy-treatment-view";
import { readHistoricalClinicalDocuments } from "../lib/historical-correction-view";
import type { SessionInfo } from "../components/SessionProvider";

const authority = vi.hoisted(() => ({ current: { username: "synthetic-clinician", role: "doctor" } as SessionInfo | null }));
const envelope = vi.hoisted(() => ({ current: { kind: "none" } as { kind: "none" | "denied" } }));
vi.mock("server-only", () => ({}));
vi.mock("../components/SessionProvider", () => ({ useSession: () => authority.current }));
vi.mock("@/lib/staff-session-admission", () => ({ selectRequestStaffEnvelope: () => Promise.resolve(envelope.current) }));

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  key: null as string | null,
  effects: new Map<number, { deps: readonly unknown[]; cleanup?: () => void }>(),
  pending: [] as (() => void)[],
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = initial;
      return [
        hooks.values[index],
        (update: unknown) => {
          hooks.values[index] = typeof update === "function" ? update(hooks.values[index]) : update;
        },
      ];
    },
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      const index = hooks.cursor++;
      const previous = hooks.effects.get(index);
      if (previous && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      previous?.cleanup?.();
      const entry = { deps, cleanup: undefined as (() => void) | undefined };
      hooks.effects.set(index, entry);
      hooks.pending.push(() => {
        entry.cleanup = effect() || undefined;
      });
    },
  };
});

import { GET as legacyGET } from "../app/api/patients/[id]/legacy/route";
import { GET as onboardingGET } from "../app/api/patients/[id]/legacy-onboarding/route";
import { POST as arrangementPOST, PATCH as arrangementPATCH } from "../app/api/patients/[id]/legacy-balance-arrangement/route";
import { GET as treatmentsGET, POST as treatmentsPOST } from "../app/api/patients/[id]/legacy-treatments/route";
import { POST as treatmentsPreviewPOST } from "../app/api/patients/[id]/legacy-treatments/preview/route";
import { GET as voidGET, POST as voidPOST } from "../app/api/patients/[id]/legacy-treatments/[agreementId]/void/route";
import { GET as docsGET, POST as docsPOST } from "../app/api/patients/[id]/historical-documents/route";
import { POST as docsPreviewPOST } from "../app/api/patients/[id]/historical-documents/preview/route";
import { POST as docsCorrectPOST } from "../app/api/patients/[id]/historical-documents/[documentId]/correct/route";

type Element = ReactElement<Record<string, unknown>>;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function clearHooks() {
  for (const entry of hooks.effects.values()) entry.cleanup?.();
  hooks.values = [];
  hooks.effects.clear();
  hooks.pending = [];
}

function renderComponent<P extends object>(Component: (props: P) => ReactElement | null, props: P): ReactNode {
  hooks.cursor = 0;
  const scope = Component(props);
  if (!scope) {
    hooks.pending.splice(0).forEach((effect) => effect());
    return null;
  }
  if (typeof scope.type === "function") {
    if (hooks.key !== (scope.key ?? String(Component.name))) {
      clearHooks();
      hooks.key = scope.key == null ? String(Component.name) : String(scope.key);
    }
    hooks.cursor = 0;
    const tree = (scope.type as (inner: P) => ReactNode)(scope.props as P);
    hooks.pending.splice(0).forEach((effect) => effect());
    return tree;
  }
  hooks.pending.splice(0).forEach((effect) => effect());
  return scope;
}

function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Element;
  return [element, ...nodes(element.props.children as ReactNode)];
}

function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join(" ");
  if (node && typeof node === "object" && "props" in node) return text((node as Element).props.children as ReactNode);
  return "";
}

async function settle() {
  for (let index = 0; index < 30; index++) await Promise.resolve();
}

beforeEach(() => {
  clearHooks();
  hooks.key = null;
  hooks.cursor = 0;
  authority.current = { username: "synthetic-clinician", role: "doctor" };
  envelope.current = { kind: "none" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  clearHooks();
  vi.unstubAllGlobals();
});

describe("M2 slice 95 clinical projections and UI controls", () => {
  it("renders clinical LegacyHistory without orphanPayments or money fields and never substitutes zeroes", async () => {
    fetchMock.mockResolvedValue(response({
      financialIncluded: false,
      treatments: [
        {
          id: 91,
          legacyNumber: 707,
          sourceKind: "legacy_import",
          historicalAsOf: null,
          treatedOn: "2024-05-12",
          doctorName: "د. سارة",
          service: "علاج عصب ضرس",
        },
      ],
    }));
    renderComponent(LegacyHistory, { patientId: 11 });
    await settle();
    const toggle = nodes(renderComponent(LegacyHistory, { patientId: 11 })).find((n) => n.type === "button")!;
    (toggle.props.onClick as () => void)();
    const tree = renderComponent(LegacyHistory, { patientId: 11 });
    const copy = text(tree);
    expect(copy).toContain("عرض سريري لمعالجات النظام السابق بلا تفاصيل مالية.");
    expect(copy).toContain("#707");
    expect(copy).toContain("علاج عصب ضرس");
    expect(copy).toContain("2024-05-12");
    expect(copy).toContain("د. سارة");
    expect(copy).not.toMatch(/السعر التاريخي|المدفوع تاريخيًا|المتبقي تاريخيًا|دفعات بلا معالجة|0\.00|ر\.ي|ر\.س/);
  });

  it("hides an empty clinical LegacyHistory archive cleanly", async () => {
    fetchMock.mockResolvedValue(response({ financialIncluded: false, treatments: [] }));
    renderComponent(LegacyHistory, { patientId: 11 });
    await settle();
    expect(renderComponent(LegacyHistory, { patientId: 11 })).toBeNull();
  });

  it("validates clinical agreements and historical documents without money fields", () => {
    const clinicalAgreements = readLegacyClinicalAgreements({
      financialIncluded: false,
      access: { add: false, edit: false, void: false },
      agreements: [
        {
          id: 14,
          patientId: 11,
          serviceName: "تاج خزفي",
          specialtyLabel: "تركيبات ثابتة",
          toothCode: 16,
          caseTitle: "تركيبات سن 16",
          historicalAsOf: "2025-03-01",
          coverageState: "verified",
          coverageSite: { mode: "per_tooth_episode", toothCode: 16, surfaces: null, episodeTeeth: null, scope: null },
          status: "live",
          createdBy: "SYN-USER",
          voidReason: null,
        },
      ],
    }, 11);
    expect(clinicalAgreements).toMatchObject({ canVoid: false, agreements: [{ id: 14, serviceName: "تاج خزفي" }] });
    expect(readLegacyClinicalAgreements({ financialIncluded: true, access: { void: false }, agreements: [] }, 11)).toBeNull();

    const clinicalDocs = readHistoricalClinicalDocuments({
      financialIncluded: false,
      canCorrect: false,
      documents: [
        {
          id: 3,
          version: 1,
          revisionId: 8,
          patientId: 11,
          createdBy: "SYN-USER",
          historicalAsOf: "2025-04-01",
          note: null,
          reason: "تسجيل اتفاق تاريخي متعدد البنود #3",
          lines: [
            {
              agreementId: 21,
              planItemId: 31,
              planId: 41,
              caseId: 51,
              serviceId: 61,
              doctorId: null,
              description: "تقويم الأسنان",
              toothCode: null,
              site: { mode: "arch", toothCode: null, surfaces: null, episodeTeeth: null, scope: "both" },
            },
          ],
          history: [{ version: 1, reason: "تسجيل اتفاق تاريخي متعدد البنود #3", created_by: "SYN-USER" }],
        },
      ],
    }, 11);
    expect(clinicalDocs).toHaveLength(1);
    expect(clinicalDocs![0].lines[0]).toMatchObject({ description: "تقويم الأسنان", planId: 41, planItemId: 31, caseId: 51 });
  });

  it("renders HistoricalDocuments in clinical mode without money and honors server canCorrect in financial mode", async () => {
    fetchMock.mockResolvedValueOnce(response({
      financialIncluded: false,
      canCorrect: true,
      documents: [
        {
          id: 3,
          version: 1,
          revisionId: 8,
          patientId: 11,
          createdBy: "SYN-USER",
          historicalAsOf: "2025-04-01",
          note: null,
          reason: "تسجيل اتفاق تاريخي",
          lines: [
            {
              agreementId: 21,
              planItemId: 31,
              planId: 41,
              caseId: 51,
              serviceId: 61,
              doctorId: null,
              description: "تقويم الأسنان",
              toothCode: null,
              site: { mode: "arch", toothCode: null, surfaces: null, episodeTeeth: null, scope: "both" },
            },
          ],
          history: [{ version: 1, reason: "تسجيل اتفاق تاريخي", created_by: "SYN-USER" }],
        },
      ],
    }));
    const onCorrect = vi.fn();
    renderComponent(HistoricalDocuments, { patientId: 11, refreshKey: 1, enabled: true, onCorrect });
    await settle();
    const clinicalTree = renderComponent(HistoricalDocuments, { patientId: 11, refreshKey: 1, enabled: true, onCorrect });
    const clinicalCopy = text(clinicalTree);
    expect(clinicalCopy).toContain("عرض سريري لبنود الاتفاق التاريخي بلا تفاصيل مالية.");
    expect(clinicalCopy).toContain("تقويم الأسنان");
    expect(clinicalCopy).not.toMatch(/المتفق عليه|المدفوع قبل النظام|تصحيح الاتفاق التاريخي/);

    // Financial mode: reception label with server canCorrect=true sees the button; admin label with canCorrect=false does not.
    const financialDoc = {
      id: 4,
      version: 1,
      revisionId: 9,
      patientId: 12,
      currency: "YER",
      createdBy: "SYN-USER",
      idempotencyKey: "hist-doc-4",
      totalMinor: 100000,
      discountMinor: 0,
      discountReason: null,
      agreedMinor: 100000,
      previouslyPaidMinor: 20000,
      remainingMinor: 80000,
      historicalAsOf: "2025-04-01",
      note: null,
      reason: "تسجيل اتفاق",
      repayment: null,
      openingPrincipalMinor: 80000,
      openingCollectedMinor: 0,
      openingRemainingMinor: 80000,
      accountDueMinor: 80000,
      scheduleVersion: 0,
      sourceHash: "a".repeat(64),
      correctionAvailable: true,
      correctionMessage: null,
      lines: [
        {
          agreementId: 22,
          planItemId: 32,
          planId: 42,
          caseId: 52,
          serviceId: 62,
          doctorId: null,
          description: "حشوة تجميلية",
          toothCode: 11,
          site: { mode: "tooth_surfaces", toothCode: 11, surfaces: "M", episodeTeeth: null, scope: null },
          unitPriceMinor: 100000,
          discountMinor: 0,
          netMinor: 100000,
        },
      ],
      history: [{ version: 1, reason: "تسجيل اتفاق", created_by: "SYN-USER" }],
    };

    authority.current = { username: "synthetic-reception", role: "reception" };
    clearHooks();
    hooks.key = null;
    fetchMock.mockResolvedValueOnce(response({ financialIncluded: true, canCorrect: true, documents: [financialDoc] }));
    renderComponent(HistoricalDocuments, { patientId: 12, refreshKey: 2, enabled: true, onCorrect });
    await settle();
    expect(text(renderComponent(HistoricalDocuments, { patientId: 12, refreshKey: 2, enabled: true, onCorrect }))).toContain("تصحيح الاتفاق التاريخي");

    authority.current = { username: "synthetic-admin", role: "admin" };
    clearHooks();
    hooks.key = null;
    fetchMock.mockResolvedValueOnce(response({ financialIncluded: true, canCorrect: false, documents: [financialDoc] }));
    renderComponent(HistoricalDocuments, { patientId: 12, refreshKey: 3, enabled: true, onCorrect });
    await settle();
    expect(text(renderComponent(HistoricalDocuments, { patientId: 12, refreshKey: 3, enabled: true, onCorrect }))).not.toContain("تصحيح الاتفاق التاريخي");
  });

  it("refuses malformed canonical envelopes with 401 no-store on all 13 slice-95 route methods without legacy fallback", async () => {
    envelope.current = { kind: "denied" };
    const req = (method = "GET") =>
      new Request("http://test.invalid/api/patients/11/test", {
        method,
        ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: "{}" }),
      });
    const p1 = { params: Promise.resolve({ id: "11" }) };
    const pVoid = { params: Promise.resolve({ id: "11", agreementId: "5" }) };
    const pDoc = { params: Promise.resolve({ id: "11", documentId: "5" }) };

    const responses = await Promise.all([
      legacyGET(req(), p1),
      onboardingGET(req(), p1),
      arrangementPOST(req("POST"), p1),
      arrangementPATCH(req("PATCH"), p1),
      treatmentsGET(req(), p1),
      treatmentsPOST(req("POST"), p1),
      treatmentsPreviewPOST(req("POST"), p1),
      voidGET(req(), pVoid),
      voidPOST(req("POST"), pVoid),
      docsGET(req(), p1),
      docsPOST(req("POST"), p1),
      docsPreviewPOST(req("POST"), p1),
      docsCorrectPOST(req("POST"), pDoc),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
    }
  });
});
