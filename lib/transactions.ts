import type { DbClient, DbPool } from "./db";

/**
 * معاملات مضمونة التراجع (P1.20) — بديل منظم عن كتل BEGIN/COMMIT اليدوية
 * المتناثرة، مع ضمانين بنيويين:
 *
 *  ١) التراجع مضمون: أي خطأ يرميه `work` (أو ينفجر داخل الاستعلامات) يمر
 *     عبر ROLLBACK قبل إعادة الرمي — فلا تظل معاملة معلّقة تُمسك أقفالًا
 *     (FOR UPDATE) وتُفسد التزامن التالي.
 *
 *  ٢) لا تسريب اتصال ولا إعادة اتصال ملوّث: يعود الاتصال إلى الـpool فقط
 *     بعد COMMIT أو ROLLBACK ناجح، وإلا يُدمَّر بـ `release(true)`.
 *
 * لا إعادة محاولة تلقائية هنا عمدًا: الكتابات المالية لا تُعاد محاولة تنفيذها
 * تلقائيًا (قد تُنفَّذ مرتين إذا كان الخطأ بعد COMMIT — unbounded retry ممنوع
 * في P1.20). إعادة المحاولة قرارٌ في الطبقة الأعلى وللعمليات القابلة
 * للإثبات idempotent فقط.
 */
export async function withTransaction<T>(
  pool: DbPool,
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  return runOwnedTransaction(pool, "BEGIN", work);
}

async function runOwnedTransaction<T>(
  pool: DbPool,
  begin: string,
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let began = false;
  let reusable = false;
  try {
    await client.query(begin);
    began = true;
    const result = await work(client);
    await client.query("COMMIT");
    reusable = true;
    return result;
  } catch (error) {
    if (began) {
      try {
        await client.query("ROLLBACK");
        reusable = true;
      } catch {
        reusable = false;
      }
    }
    throw error;
  } finally {
    if (reusable) client.release();
    else client.release(true);
  }
}

/**
 * مستوى عزل صريح للمعاملات المالية الحساسة — READ COMMITTED (الافتراضي في
 * PostgreSQL) يكفي مع الأقفال الصفّية (FOR UPDATE)، أما SERIALIZABLE فيُستخدم
 * حيث يلزم إثبات عدم التداخل البنيوي. تُستخدم داخل withTransaction:
 *
 *   await withTransaction(pool, (client) => { ... })
 */
export async function beginIsolation(
  client: DbClient,
  level: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE",
): Promise<void> {
  await client.query(`BEGIN ISOLATION LEVEL ${level}`);
}

/** معاملة بمستوى عزل صريح — نفس ضمانات withTransaction. */
export async function withIsolation<T>(
  pool: DbPool,
  level: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE",
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  return runOwnedTransaction(pool, `BEGIN ISOLATION LEVEL ${level}`, work);
}
