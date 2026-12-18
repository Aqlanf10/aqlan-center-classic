import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertRealPostgresUrl, dropPublicSchema, stubPostgresEnv } from "./_setup";

/**
 * (PAT-1) البحث عن المريض على PostgreSQL 18 كما تكتبه موظفة الاستقبال فعلًا:
 * بلا همزة، بالهاء بدل التاء المربوطة، بالكلمات بأي ترتيب، وبرقم الجوال بأي صيغة، وبرقم
 * الهوية وجوال وليّ الأمر. كان «احمد» لا يجد «أحمد» — فيُنشأ ملفٌ مكرر.
 */

assertRealPostgresUrl();
stubPostgresEnv();

const { getPool, resetPoolForTesting, ensureSchema, searchPatients, duplicateCandidates, duplicateCandidatesWith } = await import("../../lib/db");
const { findDuplicates } = await import("../../lib/duplicates");
const { normalizeSearchText, normalizedSql } = await import("../../lib/patient-search");

const ids: Record<string, number> = {};

beforeAll(async () => {
  await dropPublicSchema(process.env.DATABASE_URL!);
  await ensureSchema();
  const pool = getPool();
  const add = async (key: string, sql: string, params: unknown[]) => {
    ids[key] = (await pool.query<{ id: number }>(sql, params)).rows[0].id;
  };
  await add("legacyNumber", "INSERT INTO patients(patient_number,full_name) VALUES('P-40001','Synthetic legacy series') RETURNING id", []);
  await add("otherNumber", "INSERT INTO patients(patient_number,full_name) VALUES('OP-40001','Synthetic second series') RETURNING id", []);
  await add("ahmad", `INSERT INTO patients (patient_number, full_name, phone) VALUES ('PS-1', 'أحمد عبدالله الشرعبي', '967770111222') RETURNING id`, []);
  await add("fatima", `INSERT INTO patients (patient_number, full_name, phone) VALUES ('PS-2', 'فاطمة مصطفى', '0733444555') RETURNING id`, []);
  await add("child", `INSERT INTO patients (patient_number, full_name, guardian_name, guardian_phone, national_id)
    VALUES ('PS-3', 'مُحَمَّد علي', 'علي سعيد', '771999888', '01010123456') RETURNING id`, []);
  await add("alternate", `INSERT INTO patients (patient_number, full_name, alt_phone)
    VALUES ('PS-4', 'نموذج اصطناعي', '٧٠٠٠٠٠٠٤٣') RETURNING id`, []);
}, 120_000);
afterAll(async () => { await resetPoolForTesting(); });

const found = async (term: string) => (await searchPatients(term, 20)).map((row) => row.id);

describe("(PAT-1) smart patient search", () => {
  it.each([
    ["٧٧٠١١١٢٢٢", "ahmad"],
    ["۰۷۷۰۱۱۱۲۲۲", "ahmad"],
    ["+967 700 000 043", "alternate"],
    ["٧٠٠٠٠٠٠٤٤", null],
  ])("reviews phone matches independently of the name (%s)", async (phone, key) => {
    const input = { fullName: "مراجع مختلف", phone, altPhone: null, birthYear: null };
    for (const candidates of [await duplicateCandidates(input), await duplicateCandidatesWith(getPool(), input)]) {
      const matches = findDuplicates(input, candidates);
      expect(matches.map(m => [m.patient.id, m.reason])).toEqual(key ? [[ids[key], "phone"]] : []);
      if (key === "alternate") expect(matches[0].patient.altPhone).toBe("٧٠٠٠٠٠٠٤٣");
    }
  });

  it("finds names regardless of hamza, taa marbuta, alef maqsura and diacritics", async () => {
    expect(await found("احمد")).toContain(ids.ahmad);
    expect(await found("فاطمه")).toContain(ids.fatima);
    expect(await found("مصطفي")).toContain(ids.fatima);
    expect(await found("محمد")).toContain(ids.child);
  });

  it("keeps explicit series distinct with Latin, Arabic and Persian digits", async () => {
    for (const digits of ["40001", "٤٠٠٠١", "۴۰۰۰۱"]) {
      expect(await found(`P-${digits}`)).toEqual([ids.legacyNumber]);
      expect(await found(`OP-${digits}`)).toEqual([ids.otherNumber]);
    }
  });

  it("matches words in any order", async () => {
    expect(await found("الشرعبي احمد")).toEqual([ids.ahmad]);
    expect(await found("علي محمد")).toContain(ids.child);
  });

  it("finds phones in any form, the national id, and the guardian's phone and name", async () => {
    expect(await found("0770111222")).toEqual([ids.ahmad]);
    expect(await found("+967 733 444 555")).toEqual([ids.fatima]);
    expect(await found("٧٧١٩٩٩٨٨٨")).toEqual([ids.child]);
    expect(await found("01010123456")).toEqual([ids.child]);
    expect(await found("سعيد")).toEqual([ids.child]);
  });

  it("normalizes the database side exactly like the typed side", async () => {
    const samples = ["أحمد", "إبراهيم آمنة", "مُحَمَّد", "مصطفى", "لؤي", "٧٧٠", "Ahmad"];
    for (const sample of samples) {
      const { rows } = await getPool().query<{ value: string }>(`SELECT ${normalizedSql("$1::text")} AS value`, [sample]);
      expect(rows[0].value).toBe(normalizeSearchText(sample));
    }
  });

  it("warns about a duplicate typed without hamza or with ه for ة (candidates are fetched normalized)", async () => {
    const candidates = await duplicateCandidates({ fullName: "احمد عبدالله الشرعبي", phone: null, altPhone: null });
    expect(candidates.map((row) => row.id)).toContain(ids.ahmad);
    const fatima = await duplicateCandidates({ fullName: "فاطمه مصطفي", phone: null, altPhone: null });
    expect(fatima.map((row) => row.id)).toContain(ids.fatima);
  });
});
