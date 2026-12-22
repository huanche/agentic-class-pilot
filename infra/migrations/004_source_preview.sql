CREATE TABLE pilot.source_preview(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), draft_id uuid NOT NULL REFERENCES pilot.draft, n integer NOT NULL CHECK(n>0),
 asset_id uuid REFERENCES pilot.asset, UNIQUE(draft_id,n)
);
