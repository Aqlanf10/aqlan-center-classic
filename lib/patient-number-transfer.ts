import type { DbPool, DbClient } from "./db";

type Writer = { id: string; state: "active" | "restored" | "transferred"; origin: string | null; successor: string | null };
const writerQuery = `SELECT instance_id::text AS id,state,archive_writer::text AS origin,successor::text
  FROM patient_number_writer WHERE singleton`;

async function lockedWriter(client: DbClient): Promise<Writer> {
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('patient_import'))");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_numbering'))");
  const { rows } = await client.query<Writer>(writerQuery + " FOR UPDATE");
  if (rows.length !== 1) throw new Error("numbering_writer_unavailable");
  return rows[0];
}

/** Maintenance operation on two explicit connections. A committed, one-way handoff
 * on the original writer precedes release on the restored target. An interrupted
 * transfer leaves both sides held and may resume only for the same receiver. */
export async function transferPatientNumberWriter(source: DbPool, target: DbPool) {
  if (source === target) throw new Error("numbering_writer_mismatch");
  const to = await target.connect();
  try {
    const receiver = (await to.query<Writer>(writerQuery)).rows[0];
    if (!receiver?.origin || receiver.state === "transferred") throw new Error("numbering_restore_provenance_missing");
    const from = await source.connect();
    try {
      await from.query("BEGIN");
      const writer = await lockedWriter(from);
      if (writer.id !== receiver.origin || writer.id === receiver.id
        || writer.state === "restored" || (writer.state === "transferred" && writer.successor !== receiver.id)
        || (writer.state === "active" && receiver.state !== "restored")) throw new Error("numbering_writer_mismatch");
      await from.query("UPDATE patient_number_writer SET state='transferred',successor=$1 WHERE singleton", [receiver.id]);
      await from.query("COMMIT");

      await to.query("BEGIN");
      const locked = await lockedWriter(to);
      if (locked.id !== receiver.id || locked.origin !== writer.id || locked.state === "transferred") {
        throw new Error("numbering_receiver_changed");
      }
      if (locked.state === "active") { await to.query("COMMIT"); return; }

      const { rows: [floor] } = await from.query("SELECT aqlan_patient_number_next()::text AS next");
      // Set an inclusive ceiling; an exhausted source stays exhausted.
      if (BigInt(floor.next) > 1n) {
        const issued = BigInt(floor.next) - 1n;
        const ceiling = issued > 9223372036854775807n ? "9223372036854775807" : issued.toString();
        await to.query(`SELECT setval('patient_number_seq',greatest(last_value,$1::bigint),
          is_called OR last_value <= $1::bigint) FROM patient_number_seq`, [ceiling]);
      }
      const { rows: series } = await from.query("SELECT prefix,starting_number::text,last_issued::text FROM patient_number_series ORDER BY prefix");
      for (const row of series) {
        await to.query(`INSERT INTO patient_number_series(prefix,starting_number,last_issued) VALUES($1,$2,$3)
          ON CONFLICT(prefix) DO UPDATE SET last_issued=greatest(patient_number_series.last_issued,excluded.last_issued),
          starting_number=greatest(patient_number_series.starting_number,excluded.starting_number)`,
        [row.prefix, row.starting_number, row.last_issued]);
      }
      // Retain also explicitly assigned and subsequently retired aliases, even when
      // they lie below a floor. Read bounded batches from the permanently fenced source.
      await from.query("BEGIN READ ONLY");
      await from.query(`DECLARE historical_numbers NO SCROLL CURSOR FOR
        SELECT DISTINCT ON (aqlan_patient_number_key(patient_number),patient_id) patient_number,patient_id
        FROM (SELECT patient_number,id AS patient_id FROM patients UNION ALL SELECT patient_number,patient_id FROM retired_patient_numbers) h
        ORDER BY aqlan_patient_number_key(patient_number),patient_id,patient_number`);
      for (;;) {
        const { rows } = await from.query("FETCH FORWARD 500 FROM historical_numbers");
        if (!rows.length) break;
        await to.query(`INSERT INTO retired_patient_numbers(patient_number,patient_id)
          SELECT h.patient_number,h.patient_id FROM jsonb_to_recordset($1::jsonb) AS h(patient_number text,patient_id bigint)
          WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE aqlan_patient_number_key(p.patient_number)=aqlan_patient_number_key(h.patient_number) AND p.id=h.patient_id)
            AND NOT EXISTS (SELECT 1 FROM retired_patient_numbers r WHERE aqlan_patient_number_key(r.patient_number)=aqlan_patient_number_key(h.patient_number) AND r.patient_id=h.patient_id)
          `, [JSON.stringify(rows)]);
      }
      await from.query("COMMIT");
      await to.query("UPDATE patient_number_writer SET state='active' WHERE singleton");
      await to.query("COMMIT");
    } catch (error) {
      await Promise.allSettled([from.query("ROLLBACK"), to.query("ROLLBACK")]);
      throw error;
    } finally { from.release(); }
  } finally { to.release(); }
}
