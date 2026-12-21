import type { Client } from "pg";
import { sequenceResets } from "../backup";
import { STAFF_AUTHORITY_COLUMNS, STAFF_AUTHORITY_RELATIONS } from "../legacy-staff-schema.mjs";
import { patientNumberSequenceRestoreSql } from "../patient-numbering-backup";
import { prepareBackupSql } from "./sql.mjs";

// A checksum from the browser binds a resumable transfer, not its authority.
// Only the literal row format emitted by the clinic writer is accepted here.
// No uploaded statement, expression, identifier fragment or sequence runs as SQL.
type Row = { table: string; columns: string[]; values: (string | null)[]; identity: boolean };
type Link = { table: string; column: string; id: string; value: string };
const links: Record<string, string> = {
  plan_items: "visit_id", patients: "photo_document_id", patient_families: "guarantor_patient_id",
};
const forbidden = new Set<string>([...STAFF_AUTHORITY_RELATIONS, "patient_number_writer",
  "staff_owner_setup_tokens", "lab_dispatch_task_grants", "supplier_invoice_number_claims"]);
const excluded = new Set(["staff_owner_bindings", "staff_access_profiles", "staff_login_limits"]);
function reject(): never { throw new Error("Unsupported or incomplete clinic backup data"); }
function allowedTable(name: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name) || forbidden.has(name)) reject();
}

export function portableRows(bytes: Uint8Array) {
  if (bytes.length > 96 * 1024 * 1024) reject();
  const sql = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (sql.includes("\0")) reject();
  const { dataSql, sqlRowsStatementLines } = prepareBackupSql(sql);
  const rows: Row[] = [], repairs: Link[] = [], resets = new Set<string>();
  let floor = "", i = 0, fields = 0;
  let writer: string | null = null;
  function take(pattern: RegExp) {
    pattern.lastIndex = i;
    const match = pattern.exec(dataSql);
    if (match) i = pattern.lastIndex;
    return match;
  }
  function literal(): string | null {
    if (dataSql[i] === "'") {
      const start = ++i;
      while (i < dataSql.length) {
        const end = dataSql.indexOf("'", i);
        if (end < 0) reject();
        i = end + 1;
        if (dataSql[i] !== "'") return dataSql.slice(start, end).replaceAll("''", "'");
        i++;
      }
      reject();
    }
    const token = take(/NULL|TRUE|FALSE|-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?/y);
    if (!token) reject();
    return token[0] === "NULL" ? null : token[0];
  }
  while (i < dataSql.length) {
    if (take(/\s+|--[^\r\n]*/y)) continue;
    const insert = take(/INSERT INTO ([a-z][a-z0-9_]*) \(/y);
    if (insert) {
      const table = insert[1];
      allowedTable(table);
      const columns: string[] = [];
      do {
        const col = take(/"([a-zA-Z_][a-zA-Z0-9_]{0,62})"/y);
        if (!col || columns.includes(col[1]) || ++fields > 4_000_000 || columns.length >= 512) reject();
        columns.push(col[1]);
      } while (take(/, /y));
      const valuesStart = take(/\) (OVERRIDING SYSTEM VALUE )?VALUES \(/y);
      if (!valuesStart) reject();
      const values = columns.map((_, index) => {
        if (index && !take(/, /y)) reject();
        return literal();
      });
      if (!take(/\);/y)) reject();
      if (table === "users" || table === "parties") {
        const blocked: readonly string[] = STAFF_AUTHORITY_COLUMNS[table];
        if (columns.some(c => blocked.includes(c) || c === "is_owner")) reject();
      }
      rows.push({ table, columns, values, identity: Boolean(valuesStart[1]) });
      continue;
    }
    const link = take(/UPDATE ([a-z_]+) SET ([a-z_]+) = ([1-9][0-9]*) WHERE id = ([1-9][0-9]*);/y);
    if (link && links[link[1]] === link[2]) {
      repairs.push({ table: link[1], column: link[2], id: link[4], value: link[3] });
      continue;
    }
    if (link) reject();
    const end = dataSql.indexOf(";", i);
    if (end < 0 || end - i > 600) reject();
    const line = dataSql.slice(i, end + 1);
    const serial = /^SELECT setval\(pg_get_serial_sequence\('([a-z][a-z0-9_]*)'/.exec(line);
    const high = /^SELECT setval\('patient_number_seq', GREATEST\(last_value, ([1-9][0-9]*)::bigint\)/.exec(line);
    if (serial && line === sequenceResets([serial[1]])[0]) {
      allowedTable(serial[1]);
      resets.add(serial[1]);
    } else if (high && !floor) {
      floor = patientNumberSequenceRestoreSql(high[1], line.includes(" OR true)"));
      if (line !== floor) reject();
    } else {
      const hold = /^SELECT aqlan_hold_restored_numbering\((?:NULL|'([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})'::uuid)\);$/.exec(line);
      if (!hold || writer !== null) reject();
      writer = hold[1] ?? "";
    }
    i = end + 1;
  }
  if (!rows.length || rows.length !== sqlRowsStatementLines || !rows.some(r => r.table === "users")) reject();
  return { rows, repairs, resets, floor, writer };
}

export async function replayPortableRows(client: Client, plan: ReturnType<typeof portableRows>) {
  const columns = await client.query<{ t: string; c: string }>(
    "SELECT t.table_name AS t,c.column_name AS c FROM information_schema.tables t JOIN information_schema.columns c USING(table_schema,table_name) WHERE t.table_schema='public' AND t.table_type='BASE TABLE' AND c.is_generated='NEVER'");
  const allowed = new Set(columns.rows.map(r => r.t + "." + r.c));
  const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
  let batch: Row[] = [], key = "";
  async function flush() {
    if (!batch.length) return;
    const { table, columns: names, identity } = batch[0];
    const args: (string | null)[] = [];
    const groups = batch.map(row => "(" + row.values.map(v => "$" + args.push(v)).join(",") + ")");
    await client.query("INSERT INTO public." + quote(table) + " (" + names.map(quote).join(",") +
      ") " + (identity ? "OVERRIDING SYSTEM VALUE " : "") + "VALUES " + groups.join(","), args);
    batch = [];
  }
  for (const row of plan.rows) {
    if (excluded.has(row.table)) continue;
    if (row.columns.some(c => !allowed.has(row.table + "." + c))) reject();
    const next = [row.table, row.identity, ...row.columns].join(":");
    if (next !== key || batch.length >= 80) await flush();
    key = next;
    batch.push(row);
  }
  await flush();
  for (const r of plan.repairs) {
    const out = await client.query("UPDATE public." + quote(r.table) + " SET " + quote(r.column) + " = $1 WHERE id = $2", [r.value, r.id]);
    if (out.rowCount !== 1) reject();
  }
  for (const name of plan.resets) {
    if (excluded.has(name)) continue;
    if (!allowed.has(name + ".id")) reject();
    await client.query(sequenceResets([name])[0]);
  }
  if (plan.floor) await client.query(plan.floor);
  if (plan.writer) await client.query("SELECT aqlan_hold_restored_numbering($1::uuid)", [plan.writer]);
}
