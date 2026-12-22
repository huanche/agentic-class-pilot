-- Source references never replace the original rows.
CREATE TABLE pilot.legacy_ref (
  source text NOT NULL, source_key text NOT NULL, local_id uuid, course_id uuid REFERENCES pilot.course,
  owner_id uuid REFERENCES pilot.account, data_hash text, linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(source,source_key)
);
CREATE INDEX legacy_owner ON pilot.legacy_ref(owner_id,course_id,source);
