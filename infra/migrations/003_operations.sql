CREATE TABLE pilot.teacher_grant (
  task_id uuid PRIMARY KEY REFERENCES pilot.task, operation jsonb NOT NULL,
  consumed_at timestamptz, result jsonb
);
CREATE TABLE pilot.provider_check (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt text NOT NULL, task_id uuid NOT NULL REFERENCES pilot.task, reviewer uuid NOT NULL REFERENCES pilot.account,
  evidence_digest text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pending_provider ON pilot.model_call(task_id) WHERE state IN ('started','unknown');
CREATE INDEX session_owner ON pilot.conversation(user_id,course_id);
CREATE INDEX course_drafts ON pilot.draft(course_id,created_at DESC);
CREATE INDEX task_resource ON pilot.task(resource_id,resource_version);
CREATE INDEX current_scores ON pilot.score(publication_id,n);
