// Keep the runtime SQL byte-identical to the corresponding numbered files.
export const PRESCRIPTION_DOCTOR_SNAPSHOT_SQL = `ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS prescribing_doctor_name TEXT;
`;

export const RADIOLOGY_REQUESTS_SQL = `CREATE TABLE IF NOT EXISTS radiology_requests (
  id SERIAL PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  doctor_party_id INTEGER NOT NULL REFERENCES parties(id),
  doctor_name TEXT NOT NULL CHECK (btrim(doctor_name) <> ''),
  center_name TEXT NOT NULL CHECK (btrim(center_name) <> ''),
  requested_study TEXT NOT NULL CHECK (btrim(requested_study) <> ''),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_key UUID NOT NULL,
  UNIQUE (patient_id, created_by, request_key)
);
CREATE INDEX IF NOT EXISTS radiology_requests_patient_idx
  ON radiology_requests (patient_id, created_at DESC, id DESC);
`;
