import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { authedGet, authedMutation, harness, loginStaff } from "./_server";
import { httpTestCredential } from "./_credentials";

it("creates and authenticates a new linked Studio doctor before sealing, without conferring protected ownership", async () => {
  const h = await harness();
  const suffix = randomUUID().slice(0, 8);
  const username = `studio-before-${suffix}`;
  const displayName = `طبيب بروفة ${suffix}`;
  const password = httpTestCredential(username);
  const create = (actor: typeof h.sessions.admin) => authedMutation("/api/users", actor, "POST", JSON.stringify({
    username, displayName, password, role: "doctor", specialty: "تقويم تجريبي",
  }));
  expect((await create(h.sessions.reception)).status).toBe(403);
  const created = await create(h.sessions.admin);
  expect(created.status).toBe(201);
  const doctor = await loginStaff(username, password);
  const response = await authedGet("/api/auth/me", doctor);
  expect(response.status).toBe(200);
  const me = await response.json();
  expect(me).toMatchObject({ username, displayName, role: "doctor", isOwner: false, specialty: "تقويم تجريبي",
    clinicianLinkState: "active-doctor" });
  expect(me.doctorPartyId).toBeGreaterThan(0);
  expect(me.clinicianPartyId).toBe(me.doctorPartyId);
}, 180_000);
