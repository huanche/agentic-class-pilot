SET LOCAL search_path = pilot, public;
CREATE TABLE organization(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL);
INSERT INTO organization VALUES ('00000000-0000-4000-8000-000000000001','本地教学空间');
CREATE TABLE account(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant uuid NOT NULL REFERENCES organization, email text UNIQUE NOT NULL, passwd text NOT NULL, role text NOT NULL CHECK(role IN ('teacher','student','admin')), active boolean NOT NULL DEFAULT true, created_at timestamptz DEFAULT now());
CREATE TABLE login_session(digest text PRIMARY KEY, user_id uuid REFERENCES account NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE course(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL REFERENCES organization, owner_id uuid NOT NULL REFERENCES account,title text NOT NULL,code text UNIQUE NOT NULL, publication_id uuid, created_at timestamptz DEFAULT now());
CREATE TABLE member(course_id uuid REFERENCES course,user_id uuid REFERENCES account,PRIMARY KEY(course_id,user_id));
CREATE TABLE asset(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),course_id uuid NOT NULL REFERENCES course, sha text NOT NULL, kind text NOT NULL, size bigint NOT NULL, mime text NOT NULL, created_at timestamptz DEFAULT now(), UNIQUE(course_id,sha,kind));
CREATE TABLE material(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),course_id uuid NOT NULL REFERENCES course, name text NOT NULL, asset_id uuid NOT NULL REFERENCES asset, parsed jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE draft(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),course_id uuid NOT NULL REFERENCES course, material_id uuid NOT NULL REFERENCES material, title text NOT NULL, mode text NOT NULL, overview text NOT NULL, model text NOT NULL, outline jsonb, revision integer NOT NULL DEFAULT 1, approved boolean NOT NULL DEFAULT false, render boolean NOT NULL DEFAULT false, created_at timestamptz DEFAULT now());
CREATE TABLE page(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),draft_id uuid NOT NULL REFERENCES draft, n integer NOT NULL CHECK(n>0), revision integer NOT NULL DEFAULT 1, spec jsonb NOT NULL, content jsonb, audio_id uuid REFERENCES asset, captions jsonb, video_id uuid REFERENCES asset, UNIQUE(draft_id,n));
CREATE TABLE page_history(page_id uuid REFERENCES page,revision integer, snapshot jsonb NOT NULL, created_at timestamptz DEFAULT now(), PRIMARY KEY(page_id,revision));
CREATE TABLE publication(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), course_id uuid NOT NULL REFERENCES course, draft_id uuid NOT NULL REFERENCES draft, revision integer NOT NULL, snapshot jsonb NOT NULL,created_at timestamptz DEFAULT now(),UNIQUE(draft_id,revision),UNIQUE(course_id,id));
ALTER TABLE course ADD CONSTRAINT valid_publication FOREIGN KEY(id,publication_id) REFERENCES publication(course_id,id);
CREATE TABLE learning(user_id uuid REFERENCES account,publication_id uuid REFERENCES publication,stage integer NOT NULL DEFAULT 0,cursor integer NOT NULL DEFAULT 1,seconds real NOT NULL DEFAULT 0,revision integer NOT NULL DEFAULT 1, completed integer[] NOT NULL DEFAULT '{}',responses jsonb NOT NULL DEFAULT '{}',updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,publication_id));
CREATE TABLE score(user_id uuid REFERENCES account,publication_id uuid REFERENCES publication,n integer,choice integer NOT NULL,correct boolean NOT NULL,PRIMARY KEY(user_id,publication_id,n));
CREATE TABLE conversation(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL REFERENCES account,course_id uuid NOT NULL REFERENCES course,publication_id uuid REFERENCES publication,revision integer NOT NULL DEFAULT 0, summary text NOT NULL DEFAULT '');
CREATE TABLE message(session_id uuid REFERENCES conversation,seq integer,role text NOT NULL,body text NOT NULL,created_at timestamptz DEFAULT now(),PRIMARY KEY(session_id,seq,role));
CREATE TABLE task(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL, queue text NOT NULL, tenant_id uuid NOT NULL REFERENCES organization, user_id uuid NOT NULL REFERENCES account, course_id uuid NOT NULL REFERENCES course,
 resource_id uuid NOT NULL,resource_version integer NOT NULL,input_hash text NOT NULL,idempotency_key text NOT NULL,execution_version integer NOT NULL DEFAULT 1,token uuid,lease_until timestamptz,priority integer NOT NULL DEFAULT 20,
 status text NOT NULL DEFAULT 'pending_dispatch' CHECK(status IN ('pending_dispatch','queued','running','retry_wait','waiting_approval','cancel_requested','cancelled','succeeded','failed')),
 progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100),attempts integer NOT NULL DEFAULT 0,error_code text,result jsonb,created_at timestamptz NOT NULL DEFAULT now(),started_at timestamptz,finished_at timestamptz,checked_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,user_id,idempotency_key), UNIQUE(type,resource_id,resource_version)
);
CREATE UNIQUE INDEX single_turn ON task(resource_id) WHERE type IN ('student','teacher') AND status NOT IN ('cancelled','failed','succeeded');
CREATE INDEX task_check ON task(checked_at) WHERE status IN ('queued','retry_wait','running','cancel_requested');
CREATE INDEX task_course ON task(course_id,created_at);
CREATE TABLE outbox(task_id uuid REFERENCES task,version integer,available_at timestamptz NOT NULL DEFAULT now(),sent_at timestamptz,tries integer NOT NULL DEFAULT 0,PRIMARY KEY(task_id,version));
CREATE INDEX pending ON outbox(available_at) WHERE sent_at IS NULL;
CREATE TABLE event(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,task_id uuid REFERENCES task,resource_id uuid NOT NULL,kind text NOT NULL,data jsonb NOT NULL,created_at timestamptz DEFAULT now());
CREATE INDEX task_events ON event(task_id,id);
CREATE INDEX session_events ON event(resource_id,id);
CREATE TABLE model_call(id text PRIMARY KEY,task_id uuid NOT NULL REFERENCES task,provider text NOT NULL,model text NOT NULL,state text NOT NULL,response jsonb,tokens integer NOT NULL DEFAULT 0,cost numeric(18,8) NOT NULL DEFAULT 0,created_at timestamptz DEFAULT now());
CREATE TABLE audit(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,actor uuid REFERENCES account,action text NOT NULL,resource uuid,created_at timestamptz DEFAULT now());
CREATE TABLE worker_health(id uuid PRIMARY KEY,queue text NOT NULL, rss bigint NOT NULL,cpu real NOT NULL,seen timestamptz DEFAULT now());
