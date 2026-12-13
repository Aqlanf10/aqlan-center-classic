ALTER TABLE lab_orders ADD COLUMN requires_try_in BOOLEAN;
ALTER TABLE lab_orders ADD COLUMN piece_location TEXT CHECK (piece_location IS NULL OR piece_location IN ('clinic_prep','in_transit_to_lab','at_lab','in_transit_to_clinic','clinic_drawer','at_chair','delivered_to_patient','cancelled'));
ALTER TABLE lab_orders ADD COLUMN storage_drawer TEXT;
ALTER TABLE lab_orders ADD COLUMN storage_slot TEXT;
ALTER TABLE lab_orders ADD COLUMN custody_nurse_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE lab_orders ADD COLUMN coordinator_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE lab_orders ADD COLUMN closing_doctor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE lab_orders ADD COLUMN next_action_code TEXT;
ALTER TABLE lab_orders ADD COLUMN next_action_due_at TIMESTAMPTZ;
ALTER TABLE lab_orders ADD COLUMN next_action_owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE lab_orders ADD COLUMN current_cycle_no INTEGER NOT NULL DEFAULT 1 CHECK (current_cycle_no >= 1);
ALTER TABLE lab_orders ADD COLUMN try_in_ready_at TIMESTAMPTZ;
ALTER TABLE lab_orders ADD COLUMN final_ready_at TIMESTAMPTZ;
ALTER TABLE lab_orders ADD COLUMN doctor_closed_at TIMESTAMPTZ;
ALTER TABLE lab_orders ADD COLUMN doctor_closed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE lab_orders ADD COLUMN doctor_closing_notes TEXT;
ALTER TABLE lab_orders ADD COLUMN agreement_snapshot JSONB;

CREATE INDEX lab_orders_piece_location_idx ON lab_orders (piece_location, due_date);

ALTER TABLE appointments ADD COLUMN lab_order_id INTEGER REFERENCES lab_orders(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE appointments ADD COLUMN lab_appointment_purpose TEXT CHECK (lab_appointment_purpose IS NULL OR lab_appointment_purpose IN ('try_in','final_delivery','adjustment_check'));
ALTER TABLE appointments ADD CONSTRAINT appointments_lab_link_paired CHECK ((lab_order_id IS NULL AND lab_appointment_purpose IS NULL) OR (lab_order_id IS NOT NULL AND lab_appointment_purpose IS NOT NULL));

CREATE UNIQUE INDEX appointments_lab_order_active_uniq ON appointments (lab_order_id, lab_appointment_purpose) WHERE lab_order_id IS NOT NULL AND status IN ('booked','arrived','in_visit');
CREATE INDEX appointments_lab_order_idx ON appointments (lab_order_id) WHERE lab_order_id IS NOT NULL;

CREATE TABLE lab_custody_handoffs (
  id BIGSERIAL PRIMARY KEY,
  lab_order_id INTEGER NOT NULL REFERENCES lab_orders(id) ON DELETE CASCADE,
  cycle_no INTEGER NOT NULL DEFAULT 1 CHECK (cycle_no >= 1),
  stage_code TEXT NOT NULL CHECK (stage_code IN ('clinic_dispatch','lab_receive','try_in_dispatch','try_in_receive','adjustment_dispatch','adjustment_receive','final_dispatch','final_receive','doctor_close')),
  applicability TEXT NOT NULL DEFAULT 'recorded' CHECK (applicability IN ('recorded','not_applicable')),
  location_after TEXT NOT NULL CHECK (location_after IN ('clinic_prep','in_transit_to_lab','at_lab','in_transit_to_clinic','clinic_drawer','at_chair','delivered_to_patient','cancelled')),
  storage_drawer TEXT,
  storage_slot TEXT,
  handed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  handed_by_label TEXT,
  received_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  received_by_label TEXT,
  recorded_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  recorded_by_name TEXT NOT NULL,
  proof_kind TEXT NOT NULL CHECK (proof_kind IN ('clinic_user_ack','courier_paper_signed','lab_portal_ack','doctor_clinical_signoff','not_applicable_mark')),
  paper_receipt_ref TEXT,
  courier_name TEXT,
  notes TEXT,
  idempotency_key TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX lab_custody_handoffs_order_cycle_stage_uniq ON lab_custody_handoffs (lab_order_id, cycle_no, stage_code);
CREATE UNIQUE INDEX lab_custody_handoffs_idem_uniq ON lab_custody_handoffs (lab_order_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX lab_custody_handoffs_order_idx ON lab_custody_handoffs (lab_order_id, cycle_no, occurred_at);

CREATE FUNCTION aqlan_lab_custody_handoffs_append_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'lab_custody_handoffs is append-only (immutable custody history)';
END
$$;

CREATE TRIGGER lab_custody_handoffs_append_only
BEFORE UPDATE OR DELETE ON lab_custody_handoffs
FOR EACH ROW EXECUTE FUNCTION aqlan_lab_custody_handoffs_append_only();

CREATE TABLE lab_responsibility_handovers (
  id BIGSERIAL PRIMARY KEY,
  role_kind TEXT NOT NULL CHECK (role_kind IN ('custody_nurse','coordinator','closing_doctor')),
  lab_order_id INTEGER REFERENCES lab_orders(id) ON DELETE CASCADE,
  primary_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  substitute_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT CHECK (substitute_user_id <> primary_user_id),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_to TIMESTAMPTZ,
  reason TEXT NOT NULL,
  created_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  closed_at TIMESTAMPTZ,
  closed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX lab_responsibility_handovers_active_idx ON lab_responsibility_handovers (role_kind, primary_user_id) WHERE closed_at IS NULL;

CREATE TABLE lab_contact_attempts (
  id BIGSERIAL PRIMARY KEY,
  lab_order_id INTEGER NOT NULL REFERENCES lab_orders(id) ON DELETE CASCADE,
  appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('patient','lab')),
  channel TEXT NOT NULL CHECK (channel IN ('phone_call','whatsapp_manual','in_person','sms_manual')),
  outcome TEXT NOT NULL CHECK (outcome IN ('answered_booked','answered_needs_followup','no_answer','busy_unreachable','patient_absent_reschedule','doctor_absent_reschedule','lab_confirmed_eta','lab_delayed')),
  next_attempt_at TIMESTAMPTZ,
  notes TEXT,
  recorded_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  recorded_by_name TEXT NOT NULL,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX lab_contact_attempts_idem_uniq ON lab_contact_attempts (lab_order_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX lab_contact_attempts_order_idx ON lab_contact_attempts (lab_order_id, created_at DESC);

CREATE TABLE lab_daily_piece_audits (
  id BIGSERIAL PRIMARY KEY,
  audit_date DATE NOT NULL,
  conducted_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  conducted_by_name TEXT NOT NULL,
  expected_count INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 0,
  discrepancy_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE lab_daily_piece_audit_items (
  id BIGSERIAL PRIMARY KEY,
  audit_id BIGINT NOT NULL REFERENCES lab_daily_piece_audits(id) ON DELETE CASCADE,
  lab_order_id INTEGER NOT NULL REFERENCES lab_orders(id) ON DELETE CASCADE,
  expected_drawer TEXT,
  expected_slot TEXT,
  observed_status TEXT NOT NULL CHECK (observed_status IN ('present_matched','present_wrong_drawer','missing','unexpected_piece')),
  observed_drawer TEXT,
  observed_slot TEXT,
  notes TEXT
);

CREATE INDEX lab_daily_piece_audit_items_audit_idx ON lab_daily_piece_audit_items (audit_id);

CREATE TABLE lab_exceptions (
  id BIGSERIAL PRIMARY KEY,
  lab_order_id INTEGER NOT NULL REFERENCES lab_orders(id) ON DELETE CASCADE,
  exception_code TEXT NOT NULL CHECK (exception_code IN ('dispatched_unconfirmed_by_lab','overdue_at_lab','arrived_without_appointment','drawer_mismatch','piece_missing','patient_absent_needs_reschedule','doctor_absent_needs_reschedule','statement_variance','unassigned_owner')),
  severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info','warning','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  escalated_to_owner BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolved_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT
);

CREATE UNIQUE INDEX lab_exceptions_open_uniq ON lab_exceptions (lab_order_id, exception_code) WHERE status IN ('open','acknowledged');
CREATE INDEX lab_exceptions_status_idx ON lab_exceptions (status, escalated_to_owner, detected_at DESC);

CREATE TABLE lab_agreements (
  id SERIAL PRIMARY KEY,
  party_id INTEGER NOT NULL UNIQUE REFERENCES parties(id) ON DELETE CASCADE,
  work_turnaround_days INTEGER NOT NULL DEFAULT 7 CHECK (work_turnaround_days BETWEEN 1 AND 90),
  try_in_turnaround_days INTEGER NOT NULL DEFAULT 3 CHECK (try_in_turnaround_days BETWEEN 1 AND 60),
  adjustment_turnaround_days INTEGER NOT NULL DEFAULT 2 CHECK (adjustment_turnaround_days BETWEEN 1 AND 60),
  glaze_turnaround_days INTEGER NOT NULL DEFAULT 2 CHECK (glaze_turnaround_days BETWEEN 1 AND 60),
  remake_policy TEXT NOT NULL DEFAULT 'free_if_lab_fault' CHECK (remake_policy IN ('free_if_lab_fault','shared_50_50','full_charge_clinic_fault','warranty_window')),
  remake_warranty_days INTEGER NOT NULL DEFAULT 30 CHECK (remake_warranty_days BETWEEN 0 AND 365),
  statement_cadence TEXT NOT NULL DEFAULT 'monthly' CHECK (statement_cadence IN ('weekly','monthly')),
  statement_day SMALLINT NOT NULL DEFAULT 1 CHECK (statement_day BETWEEN 1 AND 31),
  currency TEXT NOT NULL DEFAULT 'YER' CHECK (currency IN ('YER','SAR','USD')),
  notes TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
