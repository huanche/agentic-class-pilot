-- Additive, keyed by user and the published classroom snapshot. Never edit pre-migration sessions.
CREATE TABLE pilot.history_learning (
 id uuid primary key default gen_random_uuid(),
 course_id uuid not null references pilot.course,
 user_id uuid not null references pilot.account,
 classroom text not null,
 version text not null,
 lesson jsonb not null,
 stage int not null default 0 check(stage between 0 and 6),
 revision integer not null default 1,
 completed text[] not null default '{}',
 responses jsonb not null default '{}',
 updated_at timestamptz not null default now(),
 unique(course_id,user_id,classroom,version),
 unique(id,course_id,user_id)
);
ALTER TABLE pilot.conversation ADD COLUMN history_id uuid;
ALTER TABLE pilot.conversation ADD CONSTRAINT history_owner FOREIGN KEY(history_id,course_id,user_id) REFERENCES pilot.history_learning(id,course_id,user_id);
ALTER TABLE pilot.conversation ADD CONSTRAINT one_lesson CHECK(history_id IS NULL OR publication_id IS NULL);
CREATE INDEX history_course ON pilot.history_learning(course_id,updated_at DESC);
