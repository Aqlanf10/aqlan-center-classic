import type { Pool } from "pg";
import { expect } from "vitest";

/** The writer is installation-local. Return the checked target row for full-table snapshots. */
export async function expectedRestoredNumberWriter(source: Pool, target: Pool): Promise<string> {
  const uuid = expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const originals = (await source.query("SELECT * FROM patient_number_writer")).rows;
  expect(originals).toEqual([{ singleton: true, state: "active", instance_id: uuid, archive_writer: null, successor: null }]);
  const copies = (await target.query("SELECT to_jsonb(w) AS writer, to_jsonb(w)::text AS encoded FROM patient_number_writer w")).rows;
  expect(copies).toHaveLength(1);
  expect(copies[0].writer).toEqual({
    singleton: true, state: "restored", instance_id: uuid, archive_writer: originals[0].instance_id, successor: null,
  });
  expect(copies[0].writer.instance_id).not.toBe(originals[0].instance_id);
  await expect(target.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({ code: "55000" });
  return copies[0].encoded;
}
