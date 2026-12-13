-- Independent crowns can share a prescription, including upper and lower teeth.
-- Existing single-unit and bridge membership rules remain in force.
ALTER TABLE lab_work_intents DROP CONSTRAINT lab_work_intents_group_kind_check;
ALTER TABLE lab_work_intents ADD CONSTRAINT lab_work_intents_group_kind_check
  CHECK (group_kind IN ('single','bridge','multi_crown'));
CREATE FUNCTION aqlan_multi_crown_member_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM lab_work_intents WHERE id=NEW.intent_id AND group_kind='multi_crown') THEN
    IF NEW.source_category <> 'crown' OR NEW.quantity <> 1 THEN
      RAISE EXCEPTION 'independent crown requires one crown per source tooth';
    END IF;
    IF NEW.retired_revision IS NULL AND EXISTS (SELECT 1 FROM lab_work_members WHERE intent_id=NEW.intent_id
        AND id<>NEW.id AND tooth_code=NEW.tooth_code AND retired_revision IS NULL) THEN
      RAISE EXCEPTION 'duplicate active crown for one source tooth';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lab_multi_crown_member BEFORE INSERT OR UPDATE ON lab_work_members
FOR EACH ROW EXECUTE FUNCTION aqlan_multi_crown_member_guard();

-- A grant is local to one identity generation and assignment. Never replay it
-- from a backup or accept an editable task link as permission.
CREATE TABLE lab_dispatch_task_grants (
  task_id integer NOT NULL REFERENCES hr_tasks(id) ON DELETE CASCADE,
  order_id integer NOT NULL REFERENCES lab_orders(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  realm_id uuid NOT NULL,
  generation_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  PRIMARY KEY(task_id,order_id,user_id)
);
CREATE FUNCTION aqlan_revoke_reassigned_lab_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id OR NEW.assignee_staff_id IS DISTINCT FROM OLD.assignee_staff_id
    OR NEW.is_private OR NEW.status IN ('completed','cancelled') THEN
    DELETE FROM lab_dispatch_task_grants WHERE task_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lab_dispatch_assignment_change AFTER UPDATE ON hr_tasks
FOR EACH ROW EXECUTE FUNCTION aqlan_revoke_reassigned_lab_dispatch();
