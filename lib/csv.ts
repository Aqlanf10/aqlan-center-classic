/**
 * تصدير CSV — المنطق الخالص.
 *
 * الغرض ليس التقارير: التقارير في الشاشات. الغرض **نسخة احتياطية يقرأها إنسان** وملف
 * يُرحَّل به إلى برنامج آخر. بيانات عيادة تعمل أربعة أشهر بلا ملف يخرج منها رهانٌ على
 * ألّا يخطئ أحد — والرهان يُخسر.
 */

/**
 * يهيّئ خلية واحدة.
 *
 * ثلاثة أشياء تُفسد ملف CSV صامتًا: فاصلة داخل النص فتُقسم الخلية عمودين، وسطر جديد
 * داخل ملاحظة فيُقسم الصف صفّين، وعلامة اقتباس فتُنهي الخلية في منتصفها. الاقتباس
 * المزدوج يعالجها كلها.
 */
function encodeCell(value: unknown, alwaysQuote: boolean): string {
  const raw = String(value ?? "");
  // Quoting is CSV syntax. A spreadsheet may still evaluate the decoded cell.
  // Inspect compatibility characters without rewriting the original Arabic text.
  const probe = raw.normalize("NFKC");
  const risky = /^[\p{White_Space}\p{Cf}\p{Cc}]*[=+\-@]/u.test(probe)
    || /^[\p{Z}\p{Cf}]*[\t\r\n]/u.test(probe);
  const numeric = typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value))
    || /^-(?:\d{1,3}(?:,\d{3})+|[0-9٠-٩۰-۹]+)(?:[.٫][0-9٠-٩۰-۹]+)?(?: (?:YER|SAR|USD|ر\.ي|ر\.س|\$))?$/.test(raw);
  const text = risky && !numeric ? "'" + raw : raw;
  if (!alwaysQuote && !/[",\n\r]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvCell(value: unknown): string {
  return encodeCell(value, false);
}

export function quotedCsvCell(value: unknown): string {
  return encodeCell(value, true);
}

export function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(",");
}

/**
 * ملف CSV كامل — بعلامة ترتيب البايتات (BOM).
 *
 * بلا BOM تفتح Excel الملف العربي حروفًا مشوّهة («ÙØ±ÙŠØ¶»)، فيظنّ صاحب العيادة أن
 * البيانات تلفت. ثلاثة بايتات تمنع ذلك.
 *
 * ونهايات الأسطر `\r\n` لا `\n`: هي ما تتوقعه برامج الجداول على ويندوز، وهو نظام
 * الجهاز في العيادة.
 */
export function csvFile(headers: string[], rows: unknown[][]): string {
  const lines = [csvRow(headers), ...rows.map(csvRow)];
  return `﻿${lines.join("\r\n")}\r\n`;
}

/** اسم ملف آمن: بلا مسافات ولا حروف تكسر رأس التنزيل. */
export function exportFileName(table: string, from: string, to: string): string {
  return `aqlan-${table}-${from}-to-${to}.csv`;
}
