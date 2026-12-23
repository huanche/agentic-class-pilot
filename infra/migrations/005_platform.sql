-- Keep original enrolments distinguishable from enrolments made in the new workspace.
ALTER TABLE pilot.course ADD COLUMN from_platform boolean NOT NULL DEFAULT false;
ALTER TABLE pilot.member ADD COLUMN from_platform boolean NOT NULL DEFAULT false;
