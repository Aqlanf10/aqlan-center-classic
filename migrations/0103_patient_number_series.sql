-- Each installation has a unique writer identity. A restore retains its own identity
-- and records the archive's writer as provenance, never as authority to issue.
CREATE TABLE patient_number_writer (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','restored','transferred')),
  archive_writer uuid,
  successor uuid,
  CHECK ((state = 'transferred') = (successor IS NOT NULL))
);
INSERT INTO patient_number_writer(singleton) VALUES(true);

CREATE TABLE patient_number_series (
  prefix text PRIMARY KEY CHECK (prefix ~ '^[A-Z]{1,8}$' AND prefix <> 'P'),
  starting_number bigint NOT NULL CHECK (starting_number > 0),
  last_issued bigint NOT NULL DEFAULT 0 CHECK (last_issued >= 0)
);
ALTER TABLE patient_numbering_policy ADD COLUMN prefix text NOT NULL DEFAULT 'P'
  CHECK (prefix ~ '^[A-Z]{1,8}$');

CREATE FUNCTION aqlan_hold_restored_numbering(origin uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('patient_numbering'));
  UPDATE patient_number_writer SET state='restored', archive_writer=coalesce(origin,archive_writer)
    WHERE singleton AND state <> 'transferred' AND instance_id IS DISTINCT FROM origin
      AND (archive_writer IS NULL OR origin IS NULL OR archive_writer=origin);
  IF NOT FOUND THEN RAISE EXCEPTION 'numbering restore requires a separate target'; END IF;
END $$;

CREATE FUNCTION aqlan_assert_number_writer() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM patient_number_writer WHERE singleton AND state='active') THEN
    RAISE EXCEPTION 'patient_number_issuance_held' USING ERRCODE='55000';
  END IF;
END $$;

CREATE FUNCTION aqlan_series_suffix(alias text, series text) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN split_part(upper(trim(alias)),'-',1)=series AND upper(trim(alias)) ~ '^[A-Z]{1,8}-[0-9]+$'
    THEN CASE WHEN length(ltrim(split_part(trim(alias),'-',2),'0'))>19 THEN 9223372036854775808::numeric
      ELSE coalesce(nullif(ltrim(split_part(trim(alias),'-',2),'0'),''),'0')::numeric END ELSE 0 END
$$;
CREATE FUNCTION aqlan_series_next(series text) RETURNS numeric LANGUAGE sql VOLATILE AS $$
  SELECT greatest((SELECT greatest(starting_number::numeric,last_issued::numeric+1) FROM patient_number_series WHERE prefix=series),
    coalesce((SELECT max(aqlan_series_suffix(patient_number,series))+1 FROM patients),1),
    coalesce((SELECT max(aqlan_series_suffix(patient_number,series))+1 FROM retired_patient_numbers),1))
$$;

-- Preserve the original P-series sequence, including gaps and 64-bit exhaustion.
CREATE OR REPLACE FUNCTION aqlan_allocate_patient_number() RETURNS text LANGUAGE plpgsql AS $$
DECLARE series text; number numeric;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'patient numbering requires READ COMMITTED' USING ERRCODE='25000';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('patient_import'));
  PERFORM pg_advisory_xact_lock(hashtext('patient_numbering'));
  PERFORM aqlan_assert_number_writer();
  SELECT prefix INTO series FROM patient_numbering_policy WHERE singleton;
  IF coalesce(series,'P')='P' THEN
    number := aqlan_patient_number_next();
    IF number>9223372036854775807 THEN RAISE EXCEPTION 'patient number sequence exhausted' USING ERRCODE='2200H'; END IF;
    IF number>(SELECT last_value FROM patient_number_seq) THEN PERFORM setval('patient_number_seq',number::bigint,false); END IF;
    number := nextval('patient_number_seq');
    RETURN 'P-' || lpad(number::text,greatest(5,length(number::text)),'0');
  END IF;
  number := aqlan_series_next(series);
  IF number>9223372036854775807 THEN RAISE EXCEPTION 'patient number sequence exhausted' USING ERRCODE='2200H'; END IF;
  UPDATE patient_number_series SET last_issued=number WHERE prefix=series;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing patient number series'; END IF;
  RETURN series || '-' || lpad(number::text,greatest(5,length(number::text)),'0');
END $$;

CREATE FUNCTION aqlan_patient_writer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE series text; suffix numeric;
BEGIN
  IF TG_OP='UPDATE' AND NEW.patient_number IS NOT DISTINCT FROM OLD.patient_number THEN RETURN NEW; END IF;
  -- Match the ordering and fail-fast behavior of the historical identity trigger.
  IF NOT pg_try_advisory_xact_lock(hashtext('patient_numbering')) THEN
    RAISE EXCEPTION 'patient numbering busy; refresh and retry' USING ERRCODE='55P03';
  END IF;
  PERFORM aqlan_assert_number_writer();
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  series := split_part(upper(trim(NEW.patient_number)),'-',1);
  suffix := aqlan_series_suffix(NEW.patient_number,series);
  IF series <> 'P' AND suffix>0 AND EXISTS (SELECT 1 FROM patient_number_series WHERE prefix=series) AND (
    EXISTS (SELECT 1 FROM patients WHERE id<>NEW.id AND aqlan_series_suffix(patient_number,series)=suffix)
    OR EXISTS (SELECT 1 FROM retired_patient_numbers WHERE aqlan_series_suffix(patient_number,series)=suffix)
  ) THEN RAISE EXCEPTION 'patient number is already used or retired' USING ERRCODE='23505'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER patient_number_writer_guard BEFORE INSERT OR UPDATE OF patient_number OR DELETE ON patients
FOR EACH ROW EXECUTE FUNCTION aqlan_patient_writer_guard();

-- A version may also advance to select or move a custom series. The legacy floor
-- never decreases, and staying on P still requires the strictly increasing floor.
CREATE OR REPLACE FUNCTION aqlan_patient_number_policy_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'patient numbering policy cannot be erased'; END IF;
  IF NEW.minimum_next < OLD.minimum_next OR NEW.version <> OLD.version+1
    OR (OLD.prefix='P' AND NEW.prefix='P' AND NEW.minimum_next=OLD.minimum_next) THEN
    RAISE EXCEPTION 'patient numbering policy must advance monotonically';
  END IF;
  RETURN NEW;
END $$;
