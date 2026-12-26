ALTER TABLE pilot.conversation ADD COLUMN editor_session text;
ALTER TABLE pilot.conversation ADD CONSTRAINT unique_editor_session UNIQUE(user_id,course_id,editor_session);
