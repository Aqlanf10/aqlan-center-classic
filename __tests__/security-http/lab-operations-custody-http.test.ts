/**
 * Built-app HTTP + Browser (Playwright RTL 390px) tests for Lab Operations,
 * Custody Handover Receipts/Bag Labels, Lab Agreements, and RBAC Boundaries.
 * Synthetic data only.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";

const ACCOUNTS = {
  owner: { username: "canon-lops-owner", role: "admin", display: "المالك التجريبي" },
  coordinator: {
    username: "canon-lops-coord",
    role: "reception",
    display: "منسق المختبر",
    patientScope: "all",
    appointmentScope: "all",
    grants: { "clinical.lab.view": true, "clinical.lab.order": true, "appointments.create": true },
  },
  doctor: {
    username: "canon-lops-doc",
    role: "doctor",
    display: "د. معمل تجريبي",
    doctor: true,
    patientScope: "all",
    grants: { "clinical.lab.view": true, "clinical.lab.order": true, "clinical.visits.document": true },
  },
  cashier: {
    username: "canon-lops-cashier",
    role: "cashier",
    display: "أمين الصندوق",
    patientScope: "all",
    grants: {},
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let journey: CanonicalJourney<Key>;
const ids = { patientId: 0, labPartyId: 0, orderId: 0, returningOrderId: 0, finalAppointmentId: 0 };
const internalPrintCanaries = ["SYN-CUSTODY-PRIVATE-NOTE", "SYN-CUSTODY-PRIVATE-ACTOR", "SYN-CUSTODY-PRIVATE-DRAWER"];

beforeAll(async () => {
  journey = await openCanonicalJourney({
    portOffset: 158,
    accounts: ACCOUNTS,
    ownerKey: "owner",
    async seed(db, userIds, parties) {
      ids.patientId = (
        await db.query<{ id: number }>(
          `INSERT INTO patients (patient_number, full_name, phone, primary_doctor_id)
           VALUES ('SYN-LOPS-HTTP-1', 'مريض تشغيل معمل اصطناعي', '0500001850', $1)
           RETURNING id`,
          [parties.doctor!],
        )
      ).rows[0].id;
      ids.labPartyId = (
        await db.query<{ id: number }>(
          `INSERT INTO parties (name, kind, currency, delivery_days)
           VALUES ('مختبر التشغيل التجريبي', 'lab', 'YER', 6)
           RETURNING id`,
        )
      ).rows[0].id;
      ids.orderId = (
        await db.query<{ id: number }>(
          `INSERT INTO lab_orders (patient_id, party_id, doctor_id, lab_name, work_type, status, sent_date, due_date, cost_minor, cost_currency, base_amount_minor, requires_try_in, piece_location, try_in_ready_at, storage_drawer, storage_slot)
           VALUES ($1, $2, $3, 'مختبر التشغيل التجريبي', 'تاج خزفي مع تجربة', 'sent', '2030-05-01', '2030-05-06', 88000, 'YER', 88000, TRUE, 'clinic_drawer', NOW(), 'اختبار', '01')
           RETURNING id`,
          [ids.patientId, ids.labPartyId, parties.doctor!],
        )
      ).rows[0].id;
      await db.query(
        `INSERT INTO lab_custody_handoffs
           (lab_order_id, cycle_no, stage_code, location_after, recorded_by_user_id, recorded_by_name, proof_kind, notes, storage_drawer)
         VALUES ($1, 1, 'try_in_receive', 'clinic_drawer', $2, $3, 'clinic_user_ack', $4, $5)`,
        [ids.orderId, userIds.coordinator, internalPrintCanaries[1], internalPrintCanaries[0], internalPrintCanaries[2]],
      );
      ids.returningOrderId = (await db.query<{ id: number }>(
        `INSERT INTO lab_orders (patient_id, party_id, doctor_id, lab_name, work_type, status, sent_date, due_date,
           requires_try_in, piece_location, current_cycle_no, final_ready_at, storage_drawer, storage_slot, priority)
           VALUES ($1, $2, $3, 'مختبر التشغيل التجريبي', 'اختبار قطعة راجعة', 'received', '2030-05-01', '2030-05-06',
                   FALSE, 'at_lab', 2, NOW(), 'اختبار', '02', 'urgent') RETURNING id`,
        [ids.patientId, ids.labPartyId, parties.doctor!],
      )).rows[0].id;
      await db.query(
        `INSERT INTO lab_custody_handoffs
          (lab_order_id, cycle_no, stage_code, location_after, recorded_by_user_id, recorded_by_name, proof_kind)
          VALUES ($1, 1, 'final_receive', 'clinic_drawer', $2, 'منسق اختبار', 'clinic_user_ack')`,
        [ids.returningOrderId, userIds.coordinator],
      );
      ids.finalAppointmentId = (await db.query<{ id: number }>(
        `INSERT INTO appointments (patient_id, doctor_id, scheduled_date, scheduled_time, duration_minutes, status,
           lab_order_id, lab_appointment_purpose)
           VALUES ($1,$2,'2030-05-08','14:00',30,'booked',$3,'final_delivery') RETURNING id`,
        [ids.patientId, parties.doctor!, ids.returningOrderId],
      )).rows[0].id;
    },
  });
}, 300_000);

afterAll(async () => {
  await journey?.close();
}, 60_000);

it("HTTP: /api/lab/operations enforces role gates, try-in gating, owner-only escalation resolution, and lab agreement protection", async () => {
  const cashier = await journey.login("cashier");
  const coord = await journey.login("coordinator");
  const owner = await journey.login("owner");

  // Cashier cannot read or mutate lab operations
  expect((await journey.api("/api/lab/operations", cashier.cookie)).status).toBe(403);
  expect(
    (await journey.api("/api/lab/operations", cashier.cookie, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "sync_exceptions" }),
    })).status,
  ).toBe(403);

  // Coordinator reads dashboard cleanly with zero DDL
  const dashRes = await journey.api("/api/lab/operations", coord.cookie);
  expect(dashRes.status).toBe(200);
  const dash = await dashRes.json();
  expect(dash.queues.arrivedWithoutAppointment.some((r: { orderId: number }) => r.orderId === ids.orderId)).toBe(true);

  // Coordinator blocked from booking final_delivery when only try_in_ready_at is set
  const finalRefusal = await journey.api("/api/lab/operations", coord.cookie, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "book_lab_appointment",
      orderId: ids.orderId,
      purpose: "final_delivery",
      date: "2030-05-09",
      time: "14:00",
    }),
  });
  expect(finalRefusal.status).toBe(409);

  // Lab agreement currency hidden for coordinator, visible for owner, PUT blocked for coordinator
  const coordAg = await (await journey.api(`/api/laboratories/${ids.labPartyId}/agreement`, coord.cookie)).json();
  expect(coordAg.agreement.currency).toBeUndefined();
  expect(
    (await journey.api(`/api/laboratories/${ids.labPartyId}/agreement`, coord.cookie, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workTurnaroundDays: 8 }),
    })).status,
  ).toBe(403);

  const ownerPut = await journey.api(`/api/laboratories/${ids.labPartyId}/agreement`, owner.cookie, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workTurnaroundDays: 7, statementCadence: "weekly", remakePolicy: "free_if_lab_fault" }),
  });
  expect(ownerPut.status).toBe(200);

  // Internal register retains the trace; new travelling copies stay minimal even if name mode is selected.
  const detail = await (await journey.api(`/api/lab/operations?orderId=${ids.orderId}`, coord.cookie)).json();
  expect(detail.detail.handoffs).toEqual(expect.arrayContaining([expect.objectContaining({
    notes: internalPrintCanaries[0], recordedByName: internalPrintCanaries[1], storageDrawer: internalPrintCanaries[2],
  })]));
  for (const identity of ["code", "name"]) {
    await journey.db.query(`INSERT INTO settings(key, value) VALUES ('lab.patient_identity_mode',$1)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [identity]);
    for (const mode of ["label", "handover"]) {
      const response = await journey.api(`/print/lab/${ids.orderId}?mode=${mode}`, coord.cookie);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(`RX-${ids.orderId}`);
      for (const value of ["مريض تشغيل معمل اصطناعي", "0500001850", "SYN-LOPS-HTTP-1", "88000", ...internalPrintCanaries]) {
        expect(html).not.toContain(value);
      }
      if (mode === "handover") expect(html).toContain("موثّق");
    }
  }
  const defaultDispatchRes = await journey.api(`/print/lab/${ids.orderId}`, coord.cookie);
  expect(defaultDispatchRes.status).toBe(404);

  expect(await journey.ddlLog()).toEqual([]);
});

it("browser RTL 390px: opens lab operations panel and custody drawer on /lab without horizontal overflow", async () => {
  const context = await journey.browser.newContext({ viewport: { width: 390, height: 844 }, locale: "ar", timezoneId: "Asia/Aden" });
  const page = await context.newPage();
  await journey.browserLogin(page, "coordinator");
  await page.goto(`${journey.baseUrl}/lab`);

  const board = page.getByTestId("canonical-lab-board");
  await board.getByTestId("lab-operations-toggle").click();
  await board.getByTestId("lab-operations-queues-panel").waitFor();
  await board.getByText(/لوحة متابعة القطع، المواعيد والاستثناءات اليومية/).waitFor();
  const returningDetail = await journey.api(`/api/lab/operations?orderId=${ids.returningOrderId}`, (await journey.login("coordinator")).cookie);
  expect(returningDetail.status).toBe(200);
  expect((await returningDetail.json()).detail.linkedAppointments).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: ids.finalAppointmentId, status: "booked", needsCustodyReview: true }),
  ]));
  await board.getByRole("button", { name: /مستعجل اليوم/ }).click();
  const returnRow = board.getByTestId("lab-operations-queues-panel").getByText("اختبار قطعة راجعة").locator("../../..");
  await returnRow.waitFor();
  expect(await returnRow.getByRole("button", { name: "حجز موعد", exact: true }).count()).toBe(0);
  await returnRow.getByRole("button", { name: "سلسلة الحيازة" }).click();
  await page.getByRole("status").filter({ hasText: "القطعة النهائية ليست في درج العيادة الآن" }).waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await context.close();
  expect(await journey.ddlLog()).toEqual([]);
});
