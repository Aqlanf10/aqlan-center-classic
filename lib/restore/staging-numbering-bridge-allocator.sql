-- Target-adapted independent numbering bridge allocator for aqlan-center clean DB workflow.
-- Does NOT modify historical migrations (0080/0103/0104) and always preserves aqlan_assert_number_writer().

CREATE OR REPLACE FUNCTION public.aqlan_managed_canonical_prefix(stored text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $body$
  SELECT CASE WHEN octet_length(stored) <= 20
               AND stored COLLATE "C" ~ '^[A-Z]{1,6}-([0-9]{5}|[1-9][0-9]{5,17})$'
               AND split_part(stored, '-', 2) <> '00000'
              THEN split_part(stored, '-', 1) END;
$body$;
REVOKE ALL ON FUNCTION public.aqlan_managed_canonical_prefix(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aqlan_managed_canonical_prefix(text) TO recovery_app, recovery_numbering_bridge;

CREATE OR REPLACE FUNCTION numbering_bridge.local_consumed(requested_prefix text) RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  high bigint;
  ambiguous boolean;
  too_large boolean;
  prefix_max bigint;
  series_high bigint := 0;
BEGIN
  IF requested_prefix IS NULL OR requested_prefix COLLATE "C" !~ '^[A-Z]{1,6}$' THEN
    RAISE EXCEPTION 'Invalid numbering series' USING ERRCODE = '22023';
  END IF;
  prefix_max := repeat('9', 19 - length(requested_prefix))::bigint;
  WITH identifiers AS (
    SELECT patient_number FROM public.patients
    UNION ALL SELECT patient_number FROM public.retired_patient_numbers
  ), projected AS (
    SELECT public.aqlan_managed_canonical_prefix(patient_number) AS series,
           ltrim(regexp_replace(patient_number, '[^0-9]', '', 'g'), '0') AS digits,
           patient_number
    FROM identifiers
  )
  SELECT coalesce(max(CASE WHEN length(digits) BETWEEN 1 AND 18 THEN digits::bigint END), 0),
    coalesce(bool_or(series IS NULL AND
      (requested_prefix <> 'P' OR octet_length(patient_number) <> length(patient_number))), false),
    coalesce(bool_or(length(digits) > 18 OR (series = requested_prefix AND length(digits) BETWEEN 1 AND 18 AND digits::bigint > prefix_max)), false)
    INTO high, ambiguous, too_large FROM projected WHERE series = requested_prefix OR series IS NULL;
  IF ambiguous THEN RAISE EXCEPTION 'Unreconciled historical patient number' USING ERRCODE = '55000'; END IF;
  IF too_large THEN RAISE EXCEPTION 'Historical number exceeds authority range' USING ERRCODE = '2200H'; END IF;
  IF requested_prefix = 'P' THEN
    SELECT greatest(high, CASE WHEN is_called THEN last_value ELSE 0 END)
      INTO STRICT high FROM public.patient_number_seq;
  ELSE
    SELECT coalesce(max(last_issued), 0) INTO series_high
      FROM public.patient_number_series WHERE prefix COLLATE "C" = requested_prefix;
    high := greatest(high, series_high);
  END IF;
  RETURN high;
END;
$body$;
ALTER FUNCTION numbering_bridge.local_consumed(text) OWNER TO recovery_numbering_bridge;
REVOKE ALL ON FUNCTION numbering_bridge.local_consumed(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA numbering_bridge TO recovery_app;
GRANT EXECUTE ON FUNCTION numbering_bridge.local_consumed(text) TO recovery_app;

CREATE TABLE IF NOT EXISTS numbering_bridge.patient_insert_claims (
  transaction_id xid8 NOT NULL,
  patient_number text COLLATE "C" NOT NULL,
  PRIMARY KEY (transaction_id, patient_number)
);
ALTER TABLE numbering_bridge.patient_insert_claims OWNER TO recovery_numbering_bridge;
REVOKE ALL ON numbering_bridge.patient_insert_claims FROM PUBLIC, recovery_app;

CREATE OR REPLACE FUNCTION public.aqlan_allocate_patient_number() RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  chosen text;
  policy_floor bigint;
  series_floor bigint;
  series_last bigint;
  consumed bigint;
  pending numeric;
  confirmed text;
  reserved bigint;
  reply_types_valid boolean;
  full_number text;
  maximum bigint;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'patient numbering requires READ COMMITTED' USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('patient_import'));
  PERFORM pg_advisory_xact_lock(hashtext('patient_numbering'));
  IF NOT EXISTS (SELECT 1 FROM public.patient_number_writer WHERE singleton AND state = 'active') THEN
    RAISE EXCEPTION 'patient_number_issuance_held' USING ERRCODE = '55000';
  END IF;
  LOCK TABLE public.patients IN ROW EXCLUSIVE MODE;

  SELECT coalesce(p.prefix, 'P'), coalesce(p.minimum_next, 7000)
    INTO chosen, policy_floor
    FROM public.patient_numbering_policy p
   WHERE p.singleton;
  IF NOT FOUND THEN
    chosen := 'P';
    policy_floor := 7000;
  END IF;
  IF chosen COLLATE "C" !~ '^[A-Z]{1,6}$' THEN
    RAISE EXCEPTION 'Invalid numbering prefix for independent authority' USING ERRCODE = '22023';
  END IF;
  IF chosen <> 'P' THEN
    SELECT s.starting_number, s.last_issued
      INTO series_floor, series_last
      FROM public.patient_number_series s
     WHERE s.prefix COLLATE "C" = chosen;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'missing patient number series' USING ERRCODE = '55000';
    END IF;
    policy_floor := series_floor;
  END IF;

  maximum := repeat('9', 19 - length(chosen))::bigint;
  consumed := numbering_bridge.local_consumed(chosen);
  pending := greatest(policy_floor::numeric, consumed::numeric + 1);
  IF chosen = 'P' THEN
    SELECT greatest(pending, 7000::numeric, last_value::numeric + CASE WHEN is_called THEN 1 ELSE 0 END)
      INTO STRICT pending
      FROM public.patient_number_seq;
  ELSE
    pending := greatest(pending, coalesce(series_last, 0)::numeric + 1);
  END IF;
  IF pending > maximum THEN
    RAISE EXCEPTION 'patient number sequence exhausted' USING ERRCODE = '2200H';
  END IF;

  SELECT reply.confirmed_prefix, reply.reserved_number,
         pg_typeof(reply.confirmed_prefix) = 'text'::regtype AND pg_typeof(reply.reserved_number) = 'bigint'::regtype
    INTO STRICT confirmed, reserved, reply_types_valid
    FROM numbering_bridge.reserve(chosen, consumed, pending::bigint) AS reply;
  IF NOT reply_types_valid OR confirmed COLLATE "C" IS DISTINCT FROM chosen
       OR reserved IS NULL OR reserved < pending OR reserved > maximum THEN
    RAISE EXCEPTION 'Invalid independent reservation' USING ERRCODE = '55000';
  END IF;

  IF chosen = 'P' THEN
    PERFORM setval('public.patient_number_seq'::regclass, reserved, true);
  ELSE
    INSERT INTO public.patient_number_series (prefix, starting_number, last_issued)
    VALUES (chosen, policy_floor, reserved)
    ON CONFLICT (prefix) DO UPDATE
      SET last_issued = greatest(public.patient_number_series.last_issued, EXCLUDED.last_issued);
  END IF;

  full_number := chosen || '-' || lpad(reserved::text, greatest(5, length(reserved::text)), '0');
  IF octet_length(full_number) > 20 THEN
    RAISE EXCEPTION 'Patient number exceeds 20-character contract' USING ERRCODE = '2200H';
  END IF;

  INSERT INTO numbering_bridge.patient_insert_claims (transaction_id, patient_number)
  VALUES (pg_current_xact_id(), full_number)
  ON CONFLICT DO NOTHING;

  RETURN full_number;
END;
$body$;
ALTER FUNCTION public.aqlan_allocate_patient_number() OWNER TO recovery_numbering_bridge;
REVOKE ALL ON FUNCTION public.aqlan_allocate_patient_number() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aqlan_allocate_patient_number() TO recovery_app;

CREATE OR REPLACE FUNCTION numbering_bridge.guard_patient_insert_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
BEGIN
  IF TG_RELID <> 'public.patients'::regclass THEN
    RAISE EXCEPTION 'Invalid patient table';
  END IF;
  DELETE FROM numbering_bridge.patient_insert_claims
   WHERE transaction_id = pg_current_xact_id()
     AND patient_number = NEW.patient_number COLLATE "C";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Patient number requires a fresh independent authority reservation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$body$;
ALTER FUNCTION numbering_bridge.guard_patient_insert_claim() OWNER TO recovery_numbering_bridge;
REVOKE ALL ON FUNCTION numbering_bridge.guard_patient_insert_claim() FROM PUBLIC, recovery_app;

DROP TRIGGER IF EXISTS patient_number_bridge_claim_guard ON public.patients;
CREATE TRIGGER patient_number_bridge_claim_guard
  BEFORE INSERT ON public.patients
  FOR EACH ROW EXECUTE FUNCTION numbering_bridge.guard_patient_insert_claim();
