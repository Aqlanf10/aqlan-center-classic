import { staffIdentitySchemaName } from "./staff-identity-substrate-schema.mjs";

export const STAFF_RUNTIME_SCHEMA_VERSION = 2;
/** Unregistered proposal only. Applying it does NOT seal ready, appoint an owner,
 * grant capabilities, issue a credential or authorize source restoration. */
export function staffRuntimeSchemaSql(schema = "public") {
  const s = staffIdentitySchemaName(schema);
  return `
ALTER TABLE ${s}.staff_identity_state DROP CONSTRAINT staff_identity_state_status_check;
ALTER TABLE ${s}.staff_identity_state ADD COLUMN ready_owner_subject_id UUID REFERENCES ${s}.staff_identity_subjects(subject_id) ON DELETE RESTRICT;
ALTER TABLE ${s}.staff_identity_state ADD COLUMN ready_control_epoch BIGINT;
ALTER TABLE ${s}.staff_identity_state ADD CONSTRAINT staff_identity_state_v2_readiness CHECK (
 (status='quarantined' AND ready_owner_subject_id IS NULL AND ready_control_epoch IS NULL)
 OR (status='ready' AND ready_owner_subject_id IS NOT NULL AND ready_control_epoch IS NOT NULL AND ready_control_epoch>0)
);
CREATE OR REPLACE FUNCTION ${s}.staff_identity_state_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, ${s} AS $runtime$
DECLARE g RECORD; c RECORD; b RECORD;
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'staff identity state cannot be removed'; END IF;
 SELECT * INTO g FROM ${s}.staff_identity_generations WHERE generation_id=NEW.generation_id;
 IF NOT FOUND OR g.realm_id<>NEW.realm_id THEN RAISE EXCEPTION 'identity generation mismatch'; END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'quarantined' OR NEW.registry_revision<>1 OR g.previous_generation_id IS NOT NULL OR g.reason<>'initialize' THEN RAISE EXCEPTION 'v2 initialization remains quarantined'; END IF;
 ELSIF OLD.status='ready' THEN
  IF NEW.status<>'ready' OR NEW.realm_id<>OLD.realm_id OR NEW.generation_id<>OLD.generation_id OR NEW.ready_owner_subject_id IS DISTINCT FROM OLD.ready_owner_subject_id OR NEW.ready_control_epoch IS DISTINCT FROM OLD.ready_control_epoch OR NEW.registry_revision<>OLD.registry_revision+1 OR EXISTS(SELECT 1 FROM ${s}.users WHERE authorization_mode<>'canonical') OR (SELECT count(*) FROM ${s}.users u LEFT JOIN ${s}.staff_identity_current i ON i.user_id=u.id WHERE i.user_id IS NULL)<>1 THEN
   RAISE EXCEPTION 'ready identity mutation requires a separately reviewed lifecycle';
  END IF;
  IF OLD.registry_revision<>(SELECT count(*) FROM ${s}.staff_identity_generations)+(SELECT count(*) FROM ${s}.staff_identity_binding_events) THEN
   RAISE EXCEPTION 'ready identity history incomplete before advance';
  END IF;
  SELECT * INTO c FROM ${s}.staff_authority_control WHERE singleton FOR SHARE;
  IF NOT FOUND OR c.state<>'active' OR c.realm_id<>NEW.realm_id::text OR c.binding_epoch IS DISTINCT FROM NEW.ready_control_epoch THEN RAISE EXCEPTION 'ready binding requires exact active control'; END IF;
  SELECT * INTO b FROM ${s}.staff_identity_current WHERE user_id=c.owner_user_id;
  IF NOT FOUND OR b.subject_id IS DISTINCT FROM NEW.ready_owner_subject_id THEN RAISE EXCEPTION 'ready owner incarnation mismatch'; END IF;
 ELSIF NEW.status='ready' THEN
  IF NEW.realm_id<>OLD.realm_id OR NEW.generation_id<>OLD.generation_id OR NEW.registry_revision<>OLD.registry_revision THEN RAISE EXCEPTION 'ready seal cannot mutate identity history'; END IF;
  SELECT * INTO c FROM ${s}.staff_authority_control WHERE singleton FOR SHARE;
  IF NOT FOUND OR c.state<>'active' OR c.realm_id<>NEW.realm_id::text OR c.binding_epoch IS DISTINCT FROM NEW.ready_control_epoch THEN RAISE EXCEPTION 'ready seal requires exact active control'; END IF;
  SELECT * INTO b FROM ${s}.staff_identity_current WHERE user_id=c.owner_user_id;
  IF NOT FOUND OR b.subject_id IS DISTINCT FROM NEW.ready_owner_subject_id THEN RAISE EXCEPTION 'ready owner incarnation mismatch'; END IF;
  IF EXISTS(SELECT 1 FROM ${s}.users u LEFT JOIN ${s}.staff_identity_current i ON i.user_id=u.id WHERE u.authorization_mode<>'canonical' OR i.user_id IS NULL) THEN RAISE EXCEPTION 'ready seal requires complete canonical account bindings'; END IF;
 ELSIF NEW.status='quarantined' THEN
  IF NEW.realm_id<>OLD.realm_id OR NEW.registry_revision<>OLD.registry_revision+1 THEN RAISE EXCEPTION 'invalid identity state revision'; END IF;
  IF NEW.generation_id<>OLD.generation_id AND g.previous_generation_id IS DISTINCT FROM OLD.generation_id THEN RAISE EXCEPTION 'invalid identity generation chain'; END IF;
 ELSE
  RAISE EXCEPTION 'unsupported identity state';
 END IF;
 RETURN NEW;
END
$runtime$;
CREATE OR REPLACE FUNCTION ${s}.staff_identity_subject_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, ${s} AS $runtime$
DECLARE h RECORD; u RECORD;
BEGIN
 SELECT * INTO h FROM ${s}.staff_identity_state WHERE singleton FOR SHARE;
 IF NOT FOUND OR h.status NOT IN ('quarantined','ready') OR NEW.realm_id<>h.realm_id OR NEW.created_generation_id<>h.generation_id OR NEW.created_registry_revision<>h.registry_revision THEN RAISE EXCEPTION 'invalid subject provenance'; END IF;
 IF h.status='ready' THEN
  SELECT id, authorization_mode INTO u FROM ${s}.users WHERE id=NEW.user_id_at_binding FOR SHARE;
  IF NOT FOUND OR u.authorization_mode<>'canonical' THEN RAISE EXCEPTION 'ready subject requires canonical account'; END IF;
  IF EXISTS(SELECT 1 FROM ${s}.staff_authority_control WHERE singleton AND owner_user_id=NEW.user_id_at_binding) THEN RAISE EXCEPTION 'protected owner subject is immutable in ready state'; END IF;
  IF EXISTS(SELECT 1 FROM ${s}.staff_identity_current WHERE user_id=NEW.user_id_at_binding) OR EXISTS(SELECT 1 FROM ${s}.staff_identity_binding_events WHERE user_id=NEW.user_id_at_binding) THEN RAISE EXCEPTION 'ready subject requires never-bound account'; END IF;
 END IF;
 RETURN NEW;
END
$runtime$;
CREATE OR REPLACE FUNCTION ${s}.staff_identity_event_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, ${s} AS $runtime$
DECLARE h RECORD; old_subject RECORD; new_subject RECORD;
BEGIN
 SELECT * INTO h FROM ${s}.staff_identity_state WHERE singleton FOR SHARE;
 IF NOT FOUND OR h.status NOT IN ('quarantined','ready') OR NEW.generation_id<>h.generation_id OR NEW.registry_revision<>h.registry_revision THEN RAISE EXCEPTION 'invalid binding event state'; END IF;
 IF h.status='ready' AND (NEW.previous_subject_id IS NOT NULL OR NEW.new_subject_id IS NULL) THEN RAISE EXCEPTION 'ready binding event must be initial incarnation'; END IF;
 IF NEW.previous_subject_id IS NOT NULL THEN
  SELECT * INTO old_subject FROM ${s}.staff_identity_subjects WHERE subject_id=NEW.previous_subject_id;
  IF NOT FOUND OR old_subject.realm_id<>h.realm_id OR old_subject.user_id_at_binding<>NEW.user_id THEN RAISE EXCEPTION 'invalid previous binding subject'; END IF;
  IF NOT EXISTS(SELECT 1 FROM ${s}.staff_identity_current WHERE user_id=NEW.user_id AND subject_id=NEW.previous_subject_id) THEN RAISE EXCEPTION 'binding event old subject mismatch'; END IF;
 ELSIF EXISTS(SELECT 1 FROM ${s}.staff_identity_current WHERE user_id=NEW.user_id) THEN RAISE EXCEPTION 'binding event omitted old subject'; END IF;
 IF NEW.new_subject_id IS NOT NULL THEN
  SELECT * INTO new_subject FROM ${s}.staff_identity_subjects WHERE subject_id=NEW.new_subject_id;
  IF NOT FOUND OR new_subject.realm_id<>h.realm_id OR new_subject.user_id_at_binding<>NEW.user_id OR new_subject.created_generation_id<>h.generation_id OR new_subject.created_registry_revision<>h.registry_revision THEN RAISE EXCEPTION 'historical subject cannot be rebound'; END IF;
 END IF;
 RETURN NEW;
END
$runtime$;
CREATE OR REPLACE FUNCTION ${s}.staff_identity_current_guard() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, ${s} AS $runtime$
DECLARE h RECORD; e RECORD;
BEGIN
 IF TG_OP IN ('UPDATE','TRUNCATE') THEN RAISE EXCEPTION 'current identity binding cannot be updated or truncated'; END IF;
 SELECT * INTO h FROM ${s}.staff_identity_state WHERE singleton FOR SHARE;
 IF NOT FOUND OR (TG_OP='DELETE' AND h.status<>'quarantined') OR (TG_OP='INSERT' AND h.status NOT IN ('quarantined','ready')) THEN RAISE EXCEPTION 'current binding requires quarantine'; END IF;
 SELECT * INTO e FROM ${s}.staff_identity_binding_events WHERE registry_revision=h.registry_revision;
 IF NOT FOUND OR e.generation_id<>h.generation_id THEN RAISE EXCEPTION 'current binding requires exact event'; END IF;
 IF TG_OP='DELETE' THEN
  IF e.user_id<>OLD.user_id OR e.previous_subject_id IS DISTINCT FROM OLD.subject_id THEN RAISE EXCEPTION 'current binding retirement mismatch'; END IF;
  RETURN OLD;
 END IF;
 IF h.status='ready' AND e.previous_subject_id IS NOT NULL THEN RAISE EXCEPTION 'ready current binding must be initial incarnation'; END IF;
 IF e.user_id<>NEW.user_id OR e.new_subject_id IS DISTINCT FROM NEW.subject_id OR NEW.bound_registry_revision<>h.registry_revision THEN RAISE EXCEPTION 'current binding creation mismatch'; END IF;
 RETURN NEW;
END
$runtime$;`;
}
