// Run with Node 22: node --import tsx scripts/qa/ortho-questionnaire.mjs
// Exercises the real host and editor with a synthetic versioned HTTP boundary.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { buildSeedCases } from "../../lib/orthocore/seedCases.ts";

const { outputFiles } = await build({
  stdin: { contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {SessionProvider} from "./components/SessionProvider";
    import {OrthoCoreStudioHost} from "./components/OrthoCoreStudioHost";
    import {unifiedOrthoIntent} from "./lib/ortho-unit-navigation";
    const search = window.location.search;
    const intent = unifiedOrthoIntent(search, 1);
    const session = { canonical: true, username: "synthetic", role: "admin", capabilities: ["clinical.ortho.view", "finance.invoices.view"] };
    createRoot(document.getElementById("root")).render(<SessionProvider value={session}>
      <OrthoCoreStudioHost patientId={1} search={search} context={intent.context} />
    </SessionProvider>);
  `, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, write: false, platform: "browser", jsx: "automatic",
  define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "empty" },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    let saved = { ...buildSeedCases()[0], id: "SYN-1", caseNumericId: 1, patientNumericId: 1, workspaceVersion: 1 };
    let releaseFirst;
    const held = new Promise(resolve => { releaseFirst = resolve; });
    const received = [];
    const errors = [], wrongSessionRequests = [];
    let finance = false;
    const financialReference = { state: "linked", clinicalCaseIds: [99], hasRecordedSchedule: true,
      sources: [{ kind: "invoice", sourceId: 44, planId: 7, planItemId: 8, clinicalCaseId: 99, current: true }] };
    const permissions = { "ortho.tab.sessions": true, "ortho.tab.analysis": false };
    const origin = "http://ortho-fixture.test";
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<html lang="ar" dir="rtl"><body><div id="root"></div><script src="/bundle.js"></script></body></html>' });
      if (url.pathname === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: Buffer.from(outputFiles[0].contents) });
      if (url.pathname === "/api/ortho") return route.fulfill({ json: { cases: [{ id: 1, patientId: 1, status: "active", appliance: "fixed_metal", phase: "leveling", arches: "both", slot: "022" }] } });
      if (url.pathname.includes("treatment-financial-context") || url.pathname === "/api/plans") wrongSessionRequests.push(url.pathname);
      if (url.pathname !== "/api/ortho/1/workspace") return route.fulfill({ json: {} });
      if (route.request().method() === "GET") return route.fulfill({ json: { caseId: 1, patientId: 1, version: saved.workspaceVersion, workspace: { ...saved, financialReference }, permissions: { ...permissions, "ortho.finance.view": finance }, fieldMatrix: { finance: { canRead: finance } }, blindEntryMode: false } });
      const command = route.request().postDataJSON();
      received.push(command);
      if (received.length === 1) await held;
      if (command.expectedVersion !== saved.workspaceVersion) return route.fulfill({ status: 409, json: { code: "VERSION_CONFLICT", currentVersion: saved.workspaceVersion } });
      saved = { ...command.workspace, workspaceVersion: saved.workspaceVersion + 1 };
      return route.fulfill({ json: { ok: true, workspace: saved, version: saved.workspaceVersion } });
    });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/?tab=ortho&orthoCaseId=2");
    await page.getByText(/لم تُفتح حالة بديلة/).waitFor();
    assert.equal(await page.getByTestId("unified-ortho-sessions").count(), 0);
    await page.goto(origin + "/?tab=ceph&orthoCaseId=1");
    await page.getByTestId("unified-ortho-sessions").waitFor();
    assert.equal(await page.getByRole("button", { name: "القياسات والتحليلات", exact: true }).count(), 0);
    const invoice = page.getByRole("link", { name: "فاتورة #44", exact: true });
    assert.equal(await invoice.count(), 0);
    finance = true;
    permissions["ortho.tab.analysis"] = true;
    await page.reload();
    await page.getByRole("button", { name: "القياسات والتحليلات", exact: true, pressed: true }).waitFor();
    assert.equal(await invoice.getAttribute("href"), "/print/invoice/44");
    finance = false;
    for (const [hint, label] of [["pillar=prescription", "خطة العلاج والأجهزة"], ["pillar=retention", "التثبيت"],
        ["orthoTab=overview", "البيانات"], ["orthoTab=media", "الصور والأشعة"]]) {
      await page.goto(origin + "/?tab=ortho&orthoCaseId=1&" + hint);
      await page.getByRole("button", { name: label, exact: true, pressed: true }).waitFor();
      assert.equal(await invoice.count(), 0);
    }
    await page.goto(origin + "/?tab=treatment&sub=ortho&orthoCaseId=1");
    await page.getByTestId("unified-ortho-sessions").waitFor();
    assert.equal(await page.getByRole("button", { name: "الشدّات والجلسات", exact: true, pressed: true }).count(), 1);
    assert.equal(received.length, 0);
    const tab = page.getByRole("button", { name: "الاستبيان", exact: true });
    await tab.click();
    const note = page.getByPlaceholder("سبب الزيارة بكلمات المريض...");
    const writes = () => page.waitForResponse(r => r.url().endsWith("/workspace") && r.request().method() === "PUT");
    const first = page.waitForRequest(r => r.url().endsWith("/workspace") && r.method() === "PUT");
    await page.getByRole("button", { name: "لا يوجد", exact: true }).first().click();
    await first;
    await note.fill("SYN-second-edit");
    const second = page.waitForResponse(r => r.url().endsWith("/workspace") && r.request().method() === "PUT" && r.request().postDataJSON().expectedVersion === 2);
    releaseFirst();
    assert.equal((await second).status(), 200);
    assert.equal(await note.inputValue(), "SYN-second-edit");
    assert.equal(saved.questionnaire.medicalHistory.status, "none");
    assert.equal(saved.chiefComplaintPatientWords, "SYN-second-edit");
    assert.notEqual(received[0].clientRequestId, received[1].clientRequestId);
    await page.reload();
    await tab.click();
    assert.equal(await note.inputValue(), "SYN-second-edit");
    assert.equal(await page.getByRole("button", { name: "لا يوجد", exact: true }).first().evaluate(el => el.classList.contains("bg-teal-700")), true);
    saved = { ...saved, workspaceVersion: saved.workspaceVersion + 1 };
    const conflict = writes();
    await note.fill("SYN-retained-local-draft");
    assert.equal((await conflict).status(), 409);
    await page.getByTestId("ortho-version-conflict-banner").waitFor();
    assert.equal(await note.inputValue(), "SYN-retained-local-draft");
    assert.equal(saved.chiefComplaintPatientWords, "SYN-second-edit");
    assert.deepEqual(errors, []);
    assert.deepEqual(wrongSessionRequests, []);
    await page.close();
    console.log(`PASS RTL ${width}px: case and tab routing, finance gates, overlapping edits, reload, conflict retention`);
  }
} finally {
  await browser.close();
}
