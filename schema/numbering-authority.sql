-- Independent PostgreSQL authority for durable clinic patient-numbering high-water marks.
--
-- Deploy in a dedicated authority database separate from the clinic application
-- database (and never exported in clinic `public` backups).
-- Clinic database `numbering_bridge` connects ONLY via a generation-scoped login
-- inheriting `numbering_reserver`. Lineage enrollment and generation cutover run
-- out-of-band via a separate login inheriting `numbering_operator`.

BEGIN;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'numbering_authority_custodian') THEN
    CREATE ROLE numbering_authority_custodian NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'numbering_operator') THEN
    CREATE ROLE numbering_operator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'numbering_reserver') THEN
    CREATE ROLE numbering_reserver NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$roles$;

CREATE SCHEMA numbering_authority AUTHORIZATION numbering_authority_custodian;
SET LOCAL ROLE numbering_authority_custodian;
REVOKE ALL ON SCHEMA numbering_authority FROM PUBLIC, numbering_operator, numbering_reserver;

CREATE TABLE numbering_authority.generation_admission (
  lineage text COLLATE pg_catalog."C" PRIMARY KEY
    CHECK (lineage ~ '^[A-Za-z0-9_-]{16,128}$'),
  generation text COLLATE pg_catalog."C" NOT NULL
    CHECK (generation ~ '^[A-Za-z0-9_-]{16,128}$'),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE TABLE numbering_authority.numbering_watermarks (
  lineage text COLLATE pg_catalog."C" NOT NULL
    REFERENCES numbering_authority.generation_admission(lineage),
  prefix text COLLATE pg_catalog."C" NOT NULL
    CHECK (prefix ~ '^[A-Z]{1,6}$'),
  reserved_through bigint NOT NULL
    CHECK (reserved_through BETWEEN 0 AND pg_catalog.repeat('9', 19 - pg_catalog.length(prefix))::bigint),
  selected_floor bigint NOT NULL DEFAULT 1
    CHECK (selected_floor BETWEEN CASE WHEN prefix = 'P' THEN 7000 ELSE 1 END
                              AND pg_catalog.repeat('9', 19 - pg_catalog.length(prefix))::bigint),
  PRIMARY KEY (lineage, prefix)
);

CREATE TABLE numbering_authority.series_enrollments (
  lineage text COLLATE pg_catalog."C" NOT NULL,
  prefix text COLLATE pg_catalog."C" NOT NULL,
  PRIMARY KEY (lineage, prefix),
  FOREIGN KEY (lineage, prefix) REFERENCES numbering_authority.numbering_watermarks(lineage, prefix)
);

CREATE FUNCTION numbering_authority.record_enrollment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO numbering_authority.series_enrollments (lineage, prefix)
  VALUES (NEW.lineage, NEW.prefix)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER record_enrollment
  AFTER INSERT ON numbering_authority.numbering_watermarks
  FOR EACH ROW EXECUTE FUNCTION numbering_authority.record_enrollment();

CREATE TABLE numbering_authority.numbering_choice (
  lineage text COLLATE pg_catalog."C" PRIMARY KEY
    REFERENCES numbering_authority.generation_admission(lineage),
  active_prefix text COLLATE pg_catalog."C" NOT NULL,
  complete_custom_history boolean NOT NULL DEFAULT false,
  active_first bigint NOT NULL
    CHECK (active_first BETWEEN CASE WHEN active_prefix = 'P' THEN 7000 ELSE 1 END
                            AND pg_catalog.repeat('9', 19 - pg_catalog.length(active_prefix))::bigint),
  FOREIGN KEY (lineage, active_prefix) REFERENCES numbering_authority.numbering_watermarks(lineage, prefix)
);

CREATE FUNCTION numbering_authority.guard_watermark_advance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  prefix_max bigint := pg_catalog.repeat('9', 19 - pg_catalog.length(NEW.prefix))::bigint;
BEGIN
  IF NEW.reserved_through < OLD.reserved_through OR NEW.reserved_through > prefix_max THEN
    RAISE EXCEPTION 'Invalid independent watermark advance' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER guard_watermark_advance
  BEFORE UPDATE OF reserved_through ON numbering_authority.numbering_watermarks
  FOR EACH ROW EXECUTE FUNCTION numbering_authority.guard_watermark_advance();

CREATE TABLE numbering_authority.numbering_selections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lineage text COLLATE pg_catalog."C" NOT NULL,
  generation text COLLATE pg_catalog."C" NOT NULL,
  prefix text COLLATE pg_catalog."C" NOT NULL,
  first_number bigint NOT NULL
    CHECK (first_number BETWEEN CASE WHEN prefix = 'P' THEN 7000 ELSE 1 END
                            AND pg_catalog.repeat('9', 19 - pg_catalog.length(prefix))::bigint),
  actor_principal name NOT NULL DEFAULT SESSION_USER,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  FOREIGN KEY (lineage, prefix) REFERENCES numbering_authority.series_enrollments(lineage, prefix)
);

CREATE TABLE numbering_authority.allocation_receipts (
  lineage text COLLATE pg_catalog."C" NOT NULL,
  generation text COLLATE pg_catalog."C" NOT NULL,
  prefix text COLLATE pg_catalog."C" NOT NULL,
  reserved_number bigint NOT NULL
    CHECK (reserved_number BETWEEN CASE WHEN prefix = 'P' THEN 7000 ELSE 1 END
                               AND pg_catalog.repeat('9', 19 - pg_catalog.length(prefix))::bigint),
  actor_principal name NOT NULL DEFAULT SESSION_USER,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (lineage, prefix, reserved_number),
  FOREIGN KEY (lineage, prefix) REFERENCES numbering_authority.numbering_watermarks(lineage, prefix)
);

CREATE FUNCTION numbering_authority.enroll_lineage(
  p_lineage text,
  p_generation text,
  p_reserved_through bigint,
  p_first_number bigint DEFAULT 7000,
  p_complete_custom_history boolean DEFAULT true
)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET synchronous_commit = on
AS $function$
DECLARE
  p_max CONSTANT bigint := 999999999999999999;
BEGIN
  IF p_lineage IS NULL OR p_lineage !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_generation IS NULL OR p_generation !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_reserved_through IS NULL OR p_reserved_through < 0 OR p_reserved_through > p_max
     OR p_first_number IS NULL OR p_first_number < 7000 OR p_first_number > p_max THEN
    RAISE EXCEPTION 'Invalid lineage enrollment parameters' USING ERRCODE = '22023';
  END IF;

  INSERT INTO numbering_authority.generation_admission (lineage, generation)
  VALUES (p_lineage, p_generation);

  INSERT INTO numbering_authority.numbering_watermarks (lineage, prefix, reserved_through, selected_floor)
  VALUES (p_lineage, 'P', p_reserved_through, p_first_number);

  INSERT INTO numbering_authority.numbering_choice (lineage, active_prefix, complete_custom_history, active_first)
  VALUES (p_lineage, 'P', coalesce(p_complete_custom_history, false), p_first_number);

  RETURN true;
END;
$function$;

CREATE FUNCTION numbering_authority.switch_generation(
  p_lineage text,
  p_new_generation text
)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET synchronous_commit = on
AS $function$
DECLARE
  previous_gen text;
BEGIN
  IF p_lineage IS NULL OR p_lineage !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_new_generation IS NULL OR p_new_generation !~ '^[A-Za-z0-9_-]{16,128}$' THEN
    RAISE EXCEPTION 'Invalid generation cutover parameters' USING ERRCODE = '22023';
  END IF;

  SELECT generation INTO STRICT previous_gen
    FROM numbering_authority.generation_admission
   WHERE lineage = p_lineage
   FOR UPDATE;

  UPDATE numbering_authority.generation_admission
     SET generation = p_new_generation,
         updated_at = pg_catalog.clock_timestamp()
   WHERE lineage = p_lineage;

  RETURN previous_gen;
END;
$function$;

CREATE FUNCTION numbering_authority.series_state(
  p_lineage text,
  p_expected_generation text,
  p_requested_prefix text,
  p_writing boolean,
  p_allow_new boolean
)
RETURNS TABLE(
  enrolled_prefix text,
  active_prefix text,
  active_first bigint,
  high bigint,
  available bigint,
  enrolled boolean,
  prefix_max bigint
)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  admitted text;
  scoped boolean;
  marked boolean;
  max_for_prefix bigint;
BEGIN
  IF p_lineage IS NULL OR p_lineage !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_expected_generation IS NULL OR p_expected_generation !~ '^[A-Za-z0-9_-]{16,128}$' THEN
    RAISE EXCEPTION 'Invalid authority binding' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Authority requires READ COMMITTED' USING ERRCODE = '55000';
  END IF;
  IF p_requested_prefix IS NULL OR p_requested_prefix COLLATE pg_catalog."C" !~ '^[A-Z]{1,6}$' THEN
    RAISE EXCEPTION 'Invalid reservation prefix' USING ERRCODE = '22003';
  END IF;
  max_for_prefix := pg_catalog.repeat('9', 19 - pg_catalog.length(p_requested_prefix))::bigint;

  IF p_writing THEN
    PERFORM FROM numbering_authority.generation_admission g WHERE g.lineage = p_lineage FOR UPDATE;
    PERFORM FROM numbering_authority.numbering_watermarks w
      WHERE w.lineage = p_lineage AND w.prefix COLLATE pg_catalog."C" = p_requested_prefix FOR UPDATE;
  END IF;

  SELECT g.generation,
         c.active_prefix,
         c.active_first,
         c.complete_custom_history,
         e.prefix IS NOT NULL,
         w.prefix,
         w.reserved_through,
         GREATEST(w.reserved_through + 1, w.selected_floor, CASE WHEN w.prefix = 'P' THEN 7000::bigint ELSE 1::bigint END)
    INTO STRICT admitted, active_prefix, active_first, scoped, marked, enrolled_prefix, high, available
    FROM numbering_authority.generation_admission g
    JOIN numbering_authority.numbering_choice c USING (lineage)
    LEFT JOIN numbering_authority.series_enrollments e
      ON e.lineage = g.lineage AND e.prefix COLLATE pg_catalog."C" = p_requested_prefix
    LEFT JOIN numbering_authority.numbering_watermarks w
      ON w.lineage = g.lineage AND w.prefix COLLATE pg_catalog."C" = p_requested_prefix
   WHERE g.lineage = p_lineage;

  IF admitted IS DISTINCT FROM p_expected_generation THEN
    RAISE EXCEPTION 'Generation is fenced' USING ERRCODE = '55000';
  END IF;

  enrolled := enrolled_prefix IS NOT NULL;
  IF enrolled IS DISTINCT FROM marked THEN
    RAISE EXCEPTION 'Series enrollment history is incomplete' USING ERRCODE = '55000';
  END IF;
  IF NOT enrolled THEN
    IF NOT (scoped AND p_allow_new AND p_requested_prefix <> 'P') THEN
      RAISE EXCEPTION 'Series is not enrolled' USING ERRCODE = 'P0002';
    END IF;
    enrolled_prefix := p_requested_prefix;
    high := 0;
    available := 1;
  END IF;
  IF p_writing AND available > max_for_prefix THEN
    RAISE EXCEPTION 'Series is exhausted' USING ERRCODE = '55000';
  END IF;
  prefix_max := max_for_prefix;
  RETURN NEXT;
END;
$function$;

CREATE FUNCTION numbering_authority.active_choice(
  p_lineage text,
  p_expected_generation text
)
RETURNS TABLE(active_prefix text, active_first bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  admitted text;
BEGIN
  IF p_lineage IS NULL OR p_lineage !~ '^[A-Za-z0-9_-]{16,128}$'
     OR p_expected_generation IS NULL OR p_expected_generation !~ '^[A-Za-z0-9_-]{16,128}$' THEN
    RAISE EXCEPTION 'Invalid authority binding' USING ERRCODE = '42501';
  END IF;
  SELECT g.generation, c.active_prefix, c.active_first
    INTO STRICT admitted, active_prefix, active_first
    FROM numbering_authority.generation_admission g
    JOIN numbering_authority.numbering_choice c USING (lineage)
   WHERE g.lineage = p_lineage;
  IF admitted IS DISTINCT FROM p_expected_generation THEN
    RAISE EXCEPTION 'Generation is fenced' USING ERRCODE = '55000';
  END IF;
  RETURN NEXT;
END;
$function$;

CREATE FUNCTION numbering_authority.next_available(
  p_lineage text,
  p_expected_generation text,
  p_requested_prefix text
)
RETURNS TABLE(confirmed_prefix text, next_number bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT s.enrolled_prefix, s.available
    FROM numbering_authority.series_state($1, $2, $3, false, true) s;
$function$;

CREATE FUNCTION numbering_authority.select_prefix(
  p_lineage text,
  p_expected_generation text,
  p_requested_prefix text,
  p_requested_first bigint
)
RETURNS TABLE(confirmed_prefix text, confirmed_first bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET synchronous_commit = on
AS $function$
DECLARE
  st record;
BEGIN
  SELECT * INTO STRICT st
    FROM numbering_authority.series_state(p_lineage, p_expected_generation, p_requested_prefix, true, true);
  IF p_requested_first IS NULL OR p_requested_first < st.available OR p_requested_first > st.prefix_max THEN
    RAISE EXCEPTION 'Invalid or consumed first number' USING ERRCODE = '22003';
  END IF;
  IF st.enrolled THEN
    UPDATE numbering_authority.numbering_watermarks w
       SET selected_floor = p_requested_first
     WHERE w.lineage = p_lineage AND w.prefix COLLATE pg_catalog."C" = st.enrolled_prefix;
  ELSE
    INSERT INTO numbering_authority.numbering_watermarks (lineage, prefix, reserved_through, selected_floor)
    VALUES (p_lineage, st.enrolled_prefix, 0, p_requested_first);
  END IF;
  UPDATE numbering_authority.numbering_choice c
     SET active_prefix = st.enrolled_prefix,
         active_first = p_requested_first
   WHERE c.lineage = p_lineage
   RETURNING c.active_prefix, c.active_first INTO STRICT confirmed_prefix, confirmed_first;

  INSERT INTO numbering_authority.numbering_selections (lineage, generation, prefix, first_number)
  VALUES (p_lineage, p_expected_generation, confirmed_prefix, confirmed_first);

  RETURN NEXT;
END;
$function$;

CREATE FUNCTION numbering_authority.reserve_patient_number(
  p_lineage text,
  p_expected_generation text,
  p_requested_prefix text,
  p_expected_first bigint,
  p_last_consumed bigint,
  p_pending_next bigint
)
RETURNS TABLE(confirmed_prefix text, reserved_number bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET synchronous_commit = on
AS $function$
DECLARE
  st record;
BEGIN
  SELECT * INTO STRICT st
    FROM numbering_authority.series_state(p_lineage, p_expected_generation, p_requested_prefix, true, false);
  IF st.active_prefix COLLATE pg_catalog."C" IS DISTINCT FROM st.enrolled_prefix
     OR st.active_first IS DISTINCT FROM p_expected_first THEN
    RAISE EXCEPTION 'Independent numbering choice differs' USING ERRCODE = '55000';
  END IF;
  IF p_last_consumed IS NULL OR p_last_consumed < 0
     OR p_pending_next IS NULL OR p_pending_next <= p_last_consumed
     OR p_pending_next < (CASE WHEN p_requested_prefix = 'P' THEN 7000 ELSE 1 END)
     OR p_pending_next > st.prefix_max THEN
    RAISE EXCEPTION 'Outside the reservation range' USING ERRCODE = '22003';
  END IF;
  IF st.high < p_last_consumed THEN
    RAISE EXCEPTION 'Independent history does not cover local history' USING ERRCODE = '55000';
  END IF;

  UPDATE numbering_authority.numbering_watermarks w
     SET reserved_through = GREATEST(st.available, p_pending_next)
   WHERE w.lineage = p_lineage AND w.prefix COLLATE pg_catalog."C" = st.enrolled_prefix
   RETURNING w.prefix, w.reserved_through INTO STRICT confirmed_prefix, reserved_number;

  INSERT INTO numbering_authority.allocation_receipts (lineage, generation, prefix, reserved_number)
  VALUES (p_lineage, p_expected_generation, confirmed_prefix, reserved_number);

  RETURN NEXT;
END;
$function$;

CREATE FUNCTION numbering_authority.lineage_summary(
  p_lineage text,
  OUT admitted_generation text,
  OUT active_prefix text,
  OUT active_first bigint,
  OUT watermarks jsonb,
  OUT total_receipts bigint
)
RETURNS SETOF record LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT
    g.generation AS admitted_generation,
    c.active_prefix,
    c.active_first,
    coalesce((
      SELECT pg_catalog.jsonb_object_agg(w.prefix, pg_catalog.jsonb_build_object(
        'reservedThrough', w.reserved_through::text,
        'selectedFloor', w.selected_floor::text
      ))
      FROM numbering_authority.numbering_watermarks w
      WHERE w.lineage = g.lineage
    ), '{}'::jsonb) AS watermarks,
    (SELECT count(*)::bigint FROM numbering_authority.allocation_receipts r WHERE r.lineage = g.lineage) AS total_receipts
  FROM numbering_authority.generation_admission g
  JOIN numbering_authority.numbering_choice c USING (lineage)
  WHERE g.lineage = $1;
$function$;

REVOKE ALL ON ALL TABLES IN SCHEMA numbering_authority FROM PUBLIC, numbering_operator, numbering_reserver;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA numbering_authority FROM PUBLIC, numbering_operator, numbering_reserver;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA numbering_authority FROM PUBLIC, numbering_operator, numbering_reserver;

GRANT USAGE ON SCHEMA numbering_authority TO numbering_operator, numbering_reserver;
GRANT EXECUTE ON FUNCTION
  numbering_authority.enroll_lineage(text, text, bigint, bigint, boolean),
  numbering_authority.switch_generation(text, text),
  numbering_authority.lineage_summary(text)
TO numbering_operator;
GRANT EXECUTE ON FUNCTION
  numbering_authority.active_choice(text, text),
  numbering_authority.next_available(text, text, text),
  numbering_authority.select_prefix(text, text, text, bigint),
  numbering_authority.reserve_patient_number(text, text, text, bigint, bigint, bigint)
TO numbering_reserver;

COMMIT;
