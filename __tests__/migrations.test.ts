import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * اختبارات نظام الهجرات (P1.22 — Migrations) على PGlite.
 *
 * الحالات الإلزامية الخمس:
 *  ١) قاعدة فارغة → كل الهجرات تطبَّق.
 *  ٢) قاعدة مطابقة لخط الأساس → اعتماد بلا فقد؛ امتدادات runtime تحتاج توافقًا مثبتًا.
 *  ٣) تشغيل ثانٍ → no-op.
 *  ٤) هجرة تفشل في المنتصف → تراجع كامل وحالة صحيحة وإعادة محاولة تنجح.
 *  ٥) بصمة لا تطابق → مكتشفة (fail closed).
 */

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");

const { getPool, resetPoolForTesting, ensureSchema, listUsers } = await import("@/lib/db");
const {
  migrate, migrationStatus, loadMigrationFiles, checksumOf, BASELINE_VERSION,
} = await import("@/lib/migrations");

let realFiles: Awaited<ReturnType<typeof loadMigrationFiles>>;

beforeEach(async () => {
  await resetPoolForTesting();
  if (!realFiles) realFiles = await loadMigrationFiles();
});

afterEach(async () => {
  await resetPoolForTesting();
});

/* كل اختبارٍ هنا يطبّق سلسلة الهجرات كاملةً على PGlite داخل العملية — ٢٢ هجرة
   اليوم وتزيد مع كل ميزة. مهلة vitest الافتراضية (٥ ثوانٍ) صارت الحدَّ نفسه
   (قيس ٥٫٤–٧ ثوانٍ على جهازٍ هادئ)، فسقط الاختبار بالمهلة لا بتأكيدٍ خاطئ. لا
   تأكيد على الزمن هنا؛ المهلة الصريحة ميزانيةٌ للسلسلة الكاملة لا إخفاءٌ لعطل. */
describe("نظام الهجرات المُرقَّمة", { timeout: 60_000 }, () => {
  it("يحمّل ملفات الهجرات بترتيب حتمي وبصمات صحيحة", async () => {
    expect(realFiles.length).toBeGreaterThanOrEqual(4);
    expect(realFiles[0].version).toBe(BASELINE_VERSION);
    const versions = realFiles.map((file) => file.version);
    expect([...versions].sort()).toEqual(versions);
    for (const file of realFiles) {
      expect(file.checksum).toBe(checksumOf(file.sql));
      expect(file.sql.trim().length).toBeGreaterThan(0);
    }
    expect(new Set(versions).size).toBe(versions.length);
  });

  it("قاعدة فارغة → تطبَّق كل الهجرات وينشأ المخطط كاملًا", async () => {
    const pool = getPool();
    const result = await migrate(pool, { apply: true, files: realFiles });
    expect(result.adoptedBaseline).toBe(false);
    expect(result.appliedVersions).toContain(BASELINE_VERSION);
    for (const file of realFiles) {
      expect(result.appliedVersions).toContain(file.version);
    }

    const status = await migrationStatus(pool, realFiles);
    expect(status.pending).toHaveLength(0);
    expect(status.consistent).toBe(true);
    expect(status.probe.ok).toBe(true);
    // المخطط فعلًا موجود: جدول حرج يعمل
    const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*) AS count FROM users");
    expect(Number(rows[0].count)).toBe(0); // migrations لا تبذر بيانات
  });

  it("a matching immutable baseline can be adopted without changing its synthetic rows", async () => {
    const pool = getPool();
    await pool.query(realFiles[0].sql);
    await pool.query("INSERT INTO patients(patient_number,full_name) VALUES('BASELINE-ADOPTION-SYNTHETIC','Synthetic baseline adoption')");
    const before = (await pool.query("SELECT id,patient_number,full_name FROM patients")).rows;
    const result = await migrate(pool, { apply: true, files: realFiles });
    expect(result.adoptedBaseline).toBe(true);
    expect((await pool.query("SELECT id,patient_number,full_name FROM patients")).rows).toEqual(before);
    const status = await migrationStatus(pool, realFiles);
    expect(status.consistent).toBe(true);
    expect(status.pending).toHaveLength(0);
    expect(status.applied.find(row => row.version === BASELINE_VERSION)?.adopted).toBe(true);
  });

  it("runtime 0074 adopts the exact reviewed baseline evolution without changing existing rows or migration records", async () => {
    await ensureSchema();
    const seeded = await listUsers();
    expect(seeded.length).toBeGreaterThan(0);
    const pool = getPool();
    await pool.query("INSERT INTO patients(patient_number,full_name) VALUES('RUNTIME-ADOPTION-SYNTHETIC','Synthetic runtime adoption')");
    const usersBefore = (await pool.query("SELECT * FROM users ORDER BY id")).rows;
    const patientsBefore = (await pool.query("SELECT * FROM patients ORDER BY id")).rows;
    const before = (await pool.query("SELECT * FROM schema_migrations ORDER BY version")).rows;
    expect(before.some(row => row.version === "0074")).toBe(true);
    expect(before.some(row => row.version === BASELINE_VERSION)).toBe(false);
    // The probe recognizes the exact reviewed 0074 predicate, not merely its name.
    const result = await migrate(pool, { apply: true, files: realFiles });
    expect(result).toEqual({
      adoptedBaseline: true,
      appliedVersions: realFiles.filter(file => !before.some(row => row.version === file.version)).map(file => file.version),
      alreadyUpToDate: false,
    });
    expect(await listUsers()).toEqual(seeded);
    expect((await pool.query("SELECT * FROM users ORDER BY id")).rows).toEqual(usersBefore);
    expect((await pool.query("SELECT * FROM patients ORDER BY id")).rows).toEqual(patientsBefore);
    const after = (await pool.query("SELECT * FROM schema_migrations ORDER BY version")).rows;
    expect(after.filter(row => before.some(previous => previous.version === row.version))).toEqual(before);
    expect(after.filter(row => row.adopted).map(row => row.version)).toEqual([BASELINE_VERSION]);
    expect(after.find(row => row.version === BASELINE_VERSION)).toMatchObject({
      name: realFiles[0].name, checksum: realFiles[0].checksum, adopted: true,
    });
    const status = await migrationStatus(pool, realFiles);
    expect(status.consistent).toBe(true);
    expect(status.pending).toHaveLength(0);
    expect(status.probe.ok).toBe(true);
    expect(await migrate(pool, { apply: true, files: realFiles })).toEqual({
      adoptedBaseline: false, appliedVersions: [], alreadyUpToDate: true,
    });
    expect((await pool.query("SELECT * FROM schema_migrations ORDER BY version")).rows).toEqual(after);
    expect((await pool.query("SELECT * FROM patients ORDER BY id")).rows).toEqual(patientsBefore);
    expect(await listUsers()).toEqual(seeded);
    expect((await pool.query("SELECT * FROM users ORDER BY id")).rows).toEqual(usersBefore);
  });

  it("runtime 0074 rejects a same-named index with the wrong predicate without adoption or side effects", async () => {
    await ensureSchema();
    const pool = getPool();
    await pool.query("INSERT INTO patients(patient_number,full_name) VALUES('RUNTIME-REJECTION-SYNTHETIC','Synthetic runtime rejection')");
    await pool.query("DROP INDEX lab_orders_visit_tooth_uniq");
    await pool.query(`CREATE UNIQUE INDEX lab_orders_visit_tooth_uniq ON lab_orders (visit_id, tooth_code)
      WHERE visit_id IS NOT NULL AND status <> 'cancelled' AND lab_work_intent_id IS NOT NULL`);
    const seeded = await listUsers();
    const usersBefore = (await pool.query("SELECT * FROM users ORDER BY id")).rows;
    const patientsBefore = (await pool.query("SELECT * FROM patients ORDER BY id")).rows;
    const before = (await pool.query("SELECT * FROM schema_migrations ORDER BY version")).rows;
    const indexesBefore = (await pool.query("SELECT indexname,indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname")).rows;
    expect(before.some(row => row.version === "0074")).toBe(true);
    expect(before.some(row => row.version === BASELINE_VERSION)).toBe(false);
    await expect(migrate(pool, { apply: true, files: realFiles })).rejects.toThrow(/BASELINE_SCHEMA_MISMATCH[\s\S]*lab_orders_visit_tooth_uniq/);
    const status = await migrationStatus(pool, realFiles);
    expect(status.consistent).toBe(false);
    expect(status.baselineDiff?.ok).toBe(false);
    expect(await listUsers()).toEqual(seeded);
    expect((await pool.query("SELECT * FROM users ORDER BY id")).rows).toEqual(usersBefore);
    expect((await pool.query("SELECT * FROM patients ORDER BY id")).rows).toEqual(patientsBefore);
    expect((await pool.query("SELECT * FROM schema_migrations ORDER BY version")).rows).toEqual(before);
    expect((await pool.query("SELECT indexname,indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname")).rows).toEqual(indexesBefore);
  });

  it("تشغيل ثانٍ → no-op كامل (idempotent)", async () => {
    const pool = getPool();
    await migrate(pool, { apply: true, files: realFiles });
    const again = await migrate(pool, { apply: true, files: realFiles });
    expect(again.alreadyUpToDate).toBe(true);
    expect(again.appliedVersions).toHaveLength(0);
    expect(again.adoptedBaseline).toBe(false);
  });

  it("هجرة تفشل في المنتصف → تراجع كامل، لا تسجيل، وإعادة المحاولة تنجح", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aqlan-mig-fail-"));
    try {
      const badFile = "9999_should_fail.sql";
      await writeFile(path.join(dir, badFile), [
        "CREATE TABLE IF NOT EXISTS mig_probe_will_rollback (id INTEGER PRIMARY KEY);",
        "INSERT INTO mig_probe_will_rollback VALUES (1);",
        "INSERT INTO nonexistent_table VALUES (1); -- يفشل هنا عمدًا",
      ].join("\n"));

      const { migrate: migrateWithDir, migrationStatus: statusWithDir } = await import("@/lib/migrations");
      const pool = getPool();
      await migrateWithDir(pool, { apply: true, files: realFiles });

      // محاولة تطبيق هجرة فاشلة عبر ملفات مخصصة
      const filesWithBad = [...realFiles, {
        version: "9999", name: "should_fail", filename: badFile,
        sql: await (await import("node:fs/promises")).readFile(path.join(dir, badFile), "utf8"),
        checksum: "",
      }];
      filesWithBad[filesWithBad.length - 1].checksum = checksumOf(filesWithBad[filesWithBad.length - 1].sql);

      await expect(migrateWithDir(pool, { apply: true, files: filesWithBad })).rejects.toThrow();

      // الحالة بعد الفشل: الهجرة غير مسجَّلة، والجدول الذي أنشأته تراجع بالكامل.
      const status = await statusWithDir(pool, filesWithBad);
      expect(status.pending.map((file) => file.version)).toContain("9999");
      const { rows } = await pool.query<{ exists: boolean }>(
        "SELECT to_regclass('public.mig_probe_will_rollback') IS NOT NULL AS exists",
      );
      expect(rows[0]?.exists).toBe(false); // تراجع الـDDL نفسه — DDL معاملاتي

      // إعادة المحاولة بهجرة سليمة بعد إصلاح الملف تنجح
      await writeFile(path.join(dir, badFile), [
        "CREATE TABLE IF NOT EXISTS mig_probe_will_rollback (id INTEGER PRIMARY KEY);",
        "INSERT INTO mig_probe_will_rollback VALUES (1);",
      ].join("\n"));
      const fixedSql = await (await import("node:fs/promises")).readFile(path.join(dir, badFile), "utf8");
      const fixedFiles = [...realFiles, {
        version: "9999", name: "should_fail", filename: badFile,
        sql: fixedSql, checksum: checksumOf(fixedSql),
      }];
      const retried = await migrateWithDir(pool, { apply: true, files: fixedFiles });
      expect(retried.appliedVersions).toContain("9999");
      const statusAfter = await statusWithDir(pool, fixedFiles);
      expect(statusAfter.consistent).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("بصمة لا تطابق ما طُبِّق → تُكتشف ويُرفض الاستمرار (fail closed)", async () => {
    const pool = getPool();
    await migrate(pool, { apply: true, files: realFiles });

    // ملف 0002 عُدِّل بعد التطبيق — بصمته تغيّرت.
    const tampered = realFiles.map((file) =>
      file.version === "0002"
        ? { ...file, sql: file.sql + "\n-- تعديل لاحق يفسد البصمة\n", checksum: "" }
        : file,
    );
    const tampered0002 = tampered.find((file) => file.version === "0002")!;
    tampered0002.checksum = checksumOf(tampered0002.sql);

    const status = await migrationStatus(pool, tampered);
    expect(status.checksumMismatches.map((entry) => entry.version)).toContain("0002");
    expect(status.consistent).toBe(false);

    // والتطبيق يرفض المتابعة فوقه
    await expect(migrate(pool, { apply: true, files: tampered })).rejects.toThrow();
  });

  it("صف هجرة مجهولة (من المستقبل) في القاعدة → تُبلَّغ كunknown لا كصامتة", async () => {
    const pool = getPool();
    await migrate(pool, { apply: true, files: realFiles });
    await pool.query(
      `INSERT INTO schema_migrations (version, name, checksum) VALUES ('9000', 'future', 'x')`,
    );
    const status = await migrationStatus(pool, realFiles);
    expect(status.unknownApplied.map((row) => row.version)).toContain("9000");
    expect(status.consistent).toBe(false);
  });

  it("انحراف دقيق (عمود أساسي محذوف) → BASELINE_SCHEMA_MISMATCH ولا يُسجَّل 0001 (P1-FIX-1)", async () => {
    await ensureSchema();
    const pool = getPool();
    await pool.query("ALTER TABLE payments DROP COLUMN note");
    await expect(migrate(pool, { apply: true, files: realFiles })).rejects.toThrow(/BASELINE_SCHEMA_MISMATCH/);
    // No baseline adoption on drift. Only the pre-existing runtime extensions remain.
    const { rows } = await pool.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    expect(rows.map(row => row.version)).toEqual(['0051', '0052', '0056', '0057', '0058', '0063', '0064', '0065', '0066', '0067', '0068', '0069', '0074', '0078', '0079', '0080', '0081', '0082', '0083', '0084', '0085', '0086', '0087', '0089', '0095', '0096', '0097', '0098', '0099', '0100', '0101', '0102', '0103', '0104', '0105', '0106', '0107', '0108', '0109', '0110']);
    expect(rows.some(row => row.version === BASELINE_VERSION)).toBe(false);
  });

  it("انحراف دقيق (نوع عمود مالي مختلف) → BASELINE_SCHEMA_MISMATCH", async () => {
    await ensureSchema();
    const pool = getPool();
    await pool.query("ALTER TABLE payments ALTER COLUMN amount_minor TYPE INTEGER USING amount_minor::integer");
    await expect(migrate(pool, { apply: true, files: realFiles })).rejects.toThrow(/BASELINE_SCHEMA_MISMATCH/);
  });

  it("انحراف دقيق (فهرس أساسي محذوف) → BASELINE_SCHEMA_MISMATCH", async () => {
    await ensureSchema();
    const pool = getPool();
    await pool.query("DROP INDEX visits_arrived_at_idx");
    await expect(migrate(pool, { apply: true, files: realFiles })).rejects.toThrow(/BASELINE_SCHEMA_MISMATCH/);
  });

  it("db:status يعرض الاختلاف الحقيقي عبر baselineDiff (P1-FIX-1)", async () => {
    await ensureSchema();
    const pool = getPool();
    await pool.query("ALTER TABLE payments DROP COLUMN note");
    const status = await migrationStatus(pool, realFiles);
    expect(status.baselineDiff).not.toBeNull();
    expect(status.baselineDiff!.ok).toBe(false);
    expect(status.consistent).toBe(false);
    expect(
      status.baselineDiff!.columnProblems.some(
        (problem) => problem.table === "payments" && problem.column === "note",
      ),
    ).toBe(true);
  });

  it("انحراف حرج (جدول أساسي محذوف) → الفحص يفشل مغلقًا", async () => {
    const pool = getPool();
    await migrate(pool, { apply: true, files: realFiles });
    await pool.query("DROP TABLE IF EXISTS expenses CASCADE");
    const status = await migrationStatus(pool, realFiles);
    expect(status.probe.ok).toBe(false);
    expect(status.probe.missing).toContain("جدول expenses");
    expect(status.consistent).toBe(false);
  });

  it("dry-run بلا apply → لا يغيّر شيئًا ويعرض ما سيل", async () => {
    const pool = getPool();
    const dry = await migrate(pool, { apply: false, files: realFiles });
    expect(dry.appliedVersions.length).toBeGreaterThan(0);
    // لم يُنشئ حتى جدول التسجيل
    const { rows } = await pool.query<{ exists: boolean }>(
      "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
    );
    expect(rows[0]?.exists).toBe(false);
  });

  it("الملفات ذات الأسماء غير الصالحة تُتجاهل والقائمة تظل حتمية", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aqlan-mig-names-"));
    try {
      await writeFile(path.join(dir, "README.md"), "not a migration");
      await writeFile(path.join(dir, "0000_bad-name.sql"), "SELECT 1;");
      await writeFile(path.join(dir, "123_too-short.sql"), "SELECT 1;");
      await writeFile(path.join(dir, "0001_valid_one.sql"), "CREATE TABLE IF NOT EXISTS probe_valid (id INTEGER);");
      const fromDir = await loadMigrationFiles(dir);
      expect(fromDir).toHaveLength(1);
      expect(fromDir[0].version).toBe("0001");
      expect(fromDir[0].name).toBe("valid_one");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
