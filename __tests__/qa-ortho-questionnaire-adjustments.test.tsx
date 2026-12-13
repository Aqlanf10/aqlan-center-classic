import React, { type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  memos: new Map<number, { value: unknown; deps?: readonly unknown[] }>(),
  effects: new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>(),
}));

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) {
        hooks.values[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      return [
        hooks.values[index],
        (value: unknown) => {
          hooks.values[index] =
            typeof value === "function"
              ? (value as (prev: unknown) => unknown)(hooks.values[index])
              : value;
        },
      ];
    },
    useRef: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) hooks.values[index] = { current: initial };
      return hooks.values[index];
    },
    useMemo: (compute: () => unknown, deps?: readonly unknown[]) => {
      const index = hooks.cursor++;
      const before = hooks.memos.get(index);
      if (
        before
        && deps
        && before.deps
        && deps.length === before.deps.length
        && deps.every((v, i) => Object.is(v, before.deps![i]))
      ) {
        return before.value;
      }
      const value = compute();
      hooks.memos.set(index, { value, deps });
      return value;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hooks.cursor++;
      const before = hooks.effects.get(index);
      if (
        before
        && deps
        && before.deps
        && deps.length === before.deps.length
        && deps.every((v, i) => Object.is(v, before.deps![i]))
      ) {
        return;
      }
      before?.cleanup?.();
      hooks.effects.set(index, { deps, cleanup: effect() || undefined });
    },
    useSyncExternalStore: (_sub: unknown, _getSnap: unknown, getServerSnap?: () => unknown) =>
      getServerSnap ? getServerSnap() : "",
  };
});

import { PatientWorkspace } from "@/components/orthocore/PatientWorkspace";
import { QuestionnaireTab } from "@/components/orthocore/tabs/QuestionnaireTab";
import { SessionsTab } from "@/components/orthocore/tabs/SessionsTab";
import { buildSeedCases, DEFAULT_CLINIC_SETTINGS } from "@/lib/orthocore/seedCases";
import type { PatientCase, StaffUser } from "@/lib/orthocore/types";

type AnyElement = ReactElement<Record<string, unknown>>;

function flattenElements(node: ReactNode): AnyElement[] {
  if (Array.isArray(node)) return node.flatMap(flattenElements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const el = node as AnyElement;
  if (typeof el.type === "function") {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    return [el, ...flattenElements(rendered)];
  }
  return [el, ...flattenElements(el.props.children as ReactNode)];
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textOf((node as AnyElement).props.children as ReactNode);
  }
  return "";
}

const syntheticDoctor: StaffUser = {
  id: "syn-doc-1",
  username: "syn_ortho_doc",
  fullNameAr: "د. اختبار تقويم",
  fullNameEn: "Dr. Synthetic Ortho",
  role: "doctor",
  titleAr: "أخصائي تقويم",
  titleEn: "Orthodontist",
};

beforeEach(() => {
  for (const eff of hooks.effects.values()) eff.cleanup?.();
  hooks.effects.clear();
  hooks.memos.clear();
  hooks.values = [];
  hooks.cursor = 0;
});

describe("QA-25: OrthoCore questionnaire 'لا يوجد' section save & wider adjustments UI", () => {
  it("preserves the active Questionnaire section after selecting 'لا يوجد' and saving without resetting to Page 1", async () => {
    const initialPatient: PatientCase = structuredClone(buildSeedCases()[0]!);
    initialPatient.workspaceVersion = 1;
    initialPatient.questionnaire.allergies = { status: "recorded", value: "حساسية قديمة" };

    const onSavePatient = vi.fn(async (next: PatientCase) => ({
      ...next,
      workspaceVersion: (next.workspaceVersion ?? 1) + 1,
    }));

    const renderWorkspace = (patientProp: PatientCase): ReactNode => {
      hooks.cursor = 0;
      return PatientWorkspace({
        patient: patientProp,
        settings: DEFAULT_CLINIC_SETTINGS,
        user: syntheticDoctor,
        lang: "ar",
        initialTab: "overview",
        onBack: () => {},
        onSavePatient,
      }) as ReactNode;
    };

    // 1. Initial render starts on overview (page 1), then user switches to Questionnaire
    const tree1 = flattenElements(renderWorkspace(initialPatient));
    const questionnaireTabBtn = tree1.find(
      (el) => el.type === "button" && textOf(el) === "الاستبيان",
    );
    expect(questionnaireTabBtn).toBeDefined();
    (questionnaireTabBtn!.props.onClick as () => void)();

    // 2. Render Questionnaire section & click 'لا يوجد' inside Allergies group
    const tree2 = flattenElements(renderWorkspace(initialPatient));
    const allergiesGroup = tree2.find(
      (el) =>
        el.props.role === "group"
        && el.props["aria-label"] === "الحساسية (أدوية / لاتكس / معادن كالنيكل)",
    );
    expect(allergiesGroup).toBeDefined();

    const noneBtn = flattenElements(allergiesGroup!).find(
      (el) => el.type === "button" && textOf(el) === "لا يوجد",
    );
    expect(noneBtn).toBeDefined();
    (noneBtn!.props.onClick as () => void)();

    // 3. Click explicit 'حفظ القسم' button
    const tree3 = flattenElements(renderWorkspace(initialPatient));
    const saveSectionBtn = tree3.find(
      (el) => el.props["data-testid"] === "questionnaire-save-section-btn",
    );
    expect(saveSectionBtn).toBeDefined();
    await (saveSectionBtn!.props.onClick as () => Promise<void>)();

    expect(onSavePatient).toHaveBeenCalledTimes(1);
    const savedCase = onSavePatient.mock.calls[0]![0];
    expect(savedCase.questionnaire.allergies.status).toBe("none");
    expect(savedCase.questionnaire.allergies.value).not.toBe("حساسية قديمة");

    // 4. Parent re-renders with updated server snapshot while initialTab prop is still 'overview'
    const treeAfterParentRefresh = flattenElements(
      renderWorkspace({ ...savedCase, workspaceVersion: 2 }),
    );
    // Must stay inside Questionnaire — never jump back to Overview (page 1)!
    const stillOnQuestionnaire = treeAfterParentRefresh.find(
      (el) =>
        el.props.role === "group"
        && el.props["aria-label"] === "الحساسية (أدوية / لاتكس / معادن كالنيكل)",
    );
    expect(stillOnQuestionnaire).toBeDefined();
  });

  it("renders mobile-friendly wrapping tri-state controls and wider unified Ortho adjustments form", () => {
    const samplePatient: PatientCase = structuredClone(buildSeedCases()[0]!);
    const qHtml = renderToStaticMarkup(
      React.createElement(QuestionnaireTab, {
        patient: samplePatient,
        lang: "ar",
        role: "doctor",
        actorName: "د. اختبار",
        savingState: "idle",
        onSaveSection: async () => {},
        onChange: () => {},
      }),
    );
    expect(qHtml).toContain("questionnaire-save-section-btn");
    expect(qHtml).toContain("حفظ القسم");
    expect(qHtml).toContain("لا يوجد");

    const sHtml = renderToStaticMarkup(
      React.createElement(SessionsTab, {
        patient: samplePatient,
        settings: DEFAULT_CLINIC_SETTINGS,
        lang: "ar",
        role: "doctor",
        actorName: "د. اختبار",
        onChange: () => {},
      }),
    );
    expect(sHtml).toContain("orthocore-session-tightening-form");
    expect(sHtml).toContain("min-h-11");
    expect(sHtml).toContain("سجّل شدّة وجلسة جديدة الآن");
  });
});
