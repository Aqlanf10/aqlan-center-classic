/**
 * النسخة الاحتياطية الكاملة — بيانات لا مخطط.
 *
 * لماذا لا `pg_dump`؟ لأن من يحتاج النسخة هو صاحب العيادة لا مهندس: `pg_dump` يعني
 * تثبيت أدوات، وسطر أوامر، ونسخ رابط قاعدة يحمل كلمة السر. ونسخةٌ احتياطية تحتاج
 * كل ذلك لا تُؤخذ — وأسوأ نسخة هي التي لم تُؤخذ.
 *
 * فالنسخة هنا **من داخل البرنامج**: زرٌّ يُضغط فينزل ملف إلى الجهاز. ولا يُصدَّر معه
 * المخطط لأن البرنامج ينشئه بنفسه عند أول تشغيل — فالاستعادة: قاعدة فارغة، يفتحها
 * البرنامج فيبني جداولها، ثم يُشغَّل هذا الملف عليها.
 *
 * وترتيب الجداول يُحسب من **مفاتيح القاعدة نفسها** لا من قائمة مكتوبة بيد: قائمةٌ
 * يدوية تنسى جدولًا يُضاف غدًا، فتفشل الاستعادة بخطأ مفتاح أجنبي في أسوأ لحظة.
 */

export interface TableDependency {
  table: string;
  dependsOn: string[];
}

/**
 * ترتيب الإدراج: المرجوع إليه قبل من يشير إليه.
 *
 * ترتيب طوبولوجي، والدورات — سلسلة جداول يشير آخرها إلى أولها، لا زوجًا فقط —
 * تُجمَّع بخوارزمية Tarjan في «عقدة» واحدة تُرتَّب داخليًا أبجديًا إذ لا ترتيب صحيح
 * لها أصلًا، ثم تُرتَّب العقد نفسها طوبولوجيًا فيما بينها.
 *
 * هذا يفرّق بين مشكلتين كانتا تُخلَطان في التنفيذ الأول: الدورة ذاتها (لا حلّ لها
 * غير كسرها)، وجدولٌ يعتمد على عضوٍ في دورة (له حلّ صحيح: بعد الدورة كاملة) — فكان
 * التنفيذ الأول يُسقط كل الجداول المتبقّية — الدورة وكل من يعتمد عليها، ولو بعيدًا —
 * في دفعة أبجدية واحدة، فيسبق أحيانًا جدولٌ معتمِدٌ جدوله المعتمَد عليها فعليًا.
 */
export function insertionOrder(dependencies: TableDependency[]): string[] {
  const known = new Set(dependencies.map((row) => row.table));
  const deps = new Map(
    dependencies.map((row) => [
      row.table,
      [...new Set(row.dependsOn)].filter((dep) => known.has(dep) && dep !== row.table),
    ]),
  );

  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let nextIndex = 0;

  // تكرارية بدل الاستدعاء الذاتي: عدد الجداول محدود، لكن سلامة المكدّس أولى من
  // إيجاز الاستدعاء الذاتي.
  function strongConnect(start: string): void {
    const callStack: { table: string; depIndex: number }[] = [{ table: start, depIndex: 0 }];
    indices.set(start, nextIndex);
    lowlink.set(start, nextIndex);
    nextIndex += 1;
    stack.push(start);
    onStack.add(start);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const tableDeps = deps.get(frame.table) ?? [];
      if (frame.depIndex < tableDeps.length) {
        const dep = tableDeps[frame.depIndex];
        frame.depIndex += 1;
        if (!indices.has(dep)) {
          indices.set(dep, nextIndex);
          lowlink.set(dep, nextIndex);
          nextIndex += 1;
          stack.push(dep);
          onStack.add(dep);
          callStack.push({ table: dep, depIndex: 0 });
        } else if (onStack.has(dep)) {
          lowlink.set(frame.table, Math.min(lowlink.get(frame.table)!, indices.get(dep)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1];
          lowlink.set(parent.table, Math.min(lowlink.get(parent.table)!, lowlink.get(frame.table)!));
        }
        if (lowlink.get(frame.table) === indices.get(frame.table)) {
          const component: string[] = [];
          let member: string;
          do {
            member = stack.pop()!;
            onStack.delete(member);
            component.push(member);
          } while (member !== frame.table);
          components.push(component.sort());
        }
      }
    }
  }

  for (const table of [...known].sort()) if (!indices.has(table)) strongConnect(table);

  // Tarjan يُخرج كل عقدة بعد أن تُستكشف عقد كل من تعتمد عليه — أي بترتيبٍ
  // يضع المعتمَد عليه قبل المعتمِد مباشرة، فلا حاجة لعكسه.
  return components.flat();
}

/** قيمة واحدة كما تُكتب في SQL — للتسلسل غير الواعي بالنوع (وحدة الاختبار القديمة). */
export function sqlValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return `'${value.toISOString()}'`;
  if (Buffer.isBuffer(value)) return `'\\x${value.toString("hex")}'`;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * (P1.14) التسلسل الواعي بنوع العمود — اكتشفه تدريب الاستعادة المعزول:
 *
 *  * عمود ARRAY (TEXT[]): pg يفكّه إلى مصفوفة JS، وكتابته JSON ('["x"]') تفشل
 *    الإدراج بـ«malformed array literal» — فيُكتب literal مصفوفة PostgreSQL.
 *  * عمود JSON/JSONB: pg يفكّه إلى قيمة JS (كائن/مصفوفة/نص)، ويجب كتابته JSON
 *    صحيحًا — كتابة literal مصفوفة مكانه تُنتج {"a","b"} نصًّا ليس JSON سليمًا.
 *  * ما عداهما: التسلسل القديم نفسه.
 */
export function sqlValueForColumn(value: unknown, dataType: string | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (dataType === "json" || dataType === "jsonb") {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return `'${text.replace(/'/g, "''")}'`;
  }
  if (dataType === "ARRAY" || (Array.isArray(value) && dataType === undefined)) {
    return arrayLiteral(value as unknown[]);
  }
  return sqlValue(value);
}

/**
 * Preserve PostgreSQL calendar dates and timestamp precision before the driver
 * can create a JS Date. DATE is decoded at process-local midnight, so converting
 * that Date to UTC can move the calendar day in positive-offset timezones.
 * PostgreSQL's JSON datetime encoder emits ISO text independently of DateStyle,
 * retaining microseconds, timezone offsets and infinity. Extracting its scalar
 * text also preserves SQL NULL. Only backup SELECTs use this projection; normal
 * application reads keep their existing Date/number/JSON/array decoders.
 */
export function backupSelectColumns(columns: readonly { column_name: string; data_type: string }[]): string {
  const needsIsoText = (dataType: string) => dataType === "date"
    || dataType === "timestamp with time zone" || dataType === "timestamp without time zone";
  if (!columns.some(({ data_type }) => needsIsoText(data_type))) return "*";
  return columns.map(({ column_name, data_type }) => {
    const identifier = `"${column_name.replace(/"/g, '""')}"`;
    return needsIsoText(data_type)
      ? `(pg_catalog.to_json(${identifier}) #>> '{}') AS ${identifier}`
      : identifier;
  }).join(", ");
}

/** literal مصفوفة PostgreSQL: '{...}' بعناصر مقتبسة ومهرَّبة. */
function arrayLiteral(value: unknown[]): string {
  if (value.length === 0) return "'{}'";
  const elements = value.map((element) => {
    if (element === null || element === undefined) return "NULL";
    const text = typeof element === "object" && !(element instanceof Date) && !Buffer.isBuffer(element)
      ? JSON.stringify(element) : String(element);
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  });
  return `'{${elements.join(",")}}'`;
}

export function insertStatement(
  table: string,
  columns: string[],
  row: Record<string, unknown>,
  columnTypes?: Map<string, string>,
  identityInsert = false,
): string {
  const values = columns.map((column) => {
    // Only an explicit null represents SQL NULL in a selected column.
    if (!Object.hasOwn(row, column) || row[column] === undefined) {
      throw new Error("Backup row is missing a selected column");
    }
    return sqlValueForColumn(row[column], columnTypes?.get(column));
  }).join(", ");
  return `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) ${identityInsert ? "OVERRIDING SYSTEM VALUE " : ""}VALUES (${values});`;
}

/**
 * إعادة ضبط العدّادات بعد الاستعادة.
 *
 * بلا هذا يبدأ العدّاد من واحد فوق بيانات مستعادة، فتصطدم أول فاتورة جديدة برقم
 * موجود — واستعادةٌ تبدو ناجحة ثم تنفجر عند أول عملية أسوأ من استعادة تفشل صراحةً.
 */
export function sequenceResets(tables: string[]): string[] {
  return tables.map((table) =>
    `SELECT setval(pg_get_serial_sequence('${table}', 'id'), ` +
    `COALESCE((SELECT MAX(id) FROM ${table}), 1), ` +
    `(SELECT MAX(id) IS NOT NULL FROM ${table})) ` +
    `WHERE pg_get_serial_sequence('${table}', 'id') IS NOT NULL;`,
  );
}

export function backupFileName(clinicDate: string, clinicTime: string): string {
  return `aqlan-center-${clinicDate}_${clinicTime.replace(":", "")}.sql`;
}
