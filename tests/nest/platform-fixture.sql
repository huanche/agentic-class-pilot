-- Only loaded by the disposable database integration test.
CREATE TABLE public."user"(id uuid PRIMARY KEY, email text UNIQUE, full_name text,role text,hashed_password text,is_active boolean,is_superuser boolean,created_at timestamptz default now());
CREATE TABLE browser_session(token_hash text PRIMARY KEY,user_id uuid,expires_at timestamptz,last_seen_at timestamptz default now(),student_seen_at timestamptz,student_session_key text);
CREATE TABLE emailverification(id uuid PRIMARY KEY,email text,code_hash text,attempts int,created_at timestamptz,expires_at timestamptz);
CREATE TABLE course(id uuid PRIMARY KEY,title text,description text,created_at timestamptz,owner_id uuid,enroll_code text UNIQUE);
CREATE TABLE enrollment(id uuid PRIMARY KEY,course_id uuid,student_id uuid,created_at timestamptz,UNIQUE(course_id,student_id));
CREATE TABLE teacher_course_link(course_id uuid PRIMARY KEY,external_course_id text);
CREATE TABLE course_student_profile(course_id uuid,student_number text,name text,major text,grade text,gender text,user_id uuid,updated_at timestamptz,PRIMARY KEY(course_id,student_number));
CREATE TABLE user_model_config(user_id uuid primary key,config jsonb,updated_at timestamptz);
CREATE SCHEMA student;
CREATE TABLE student.published_lesson_knowledge(course_id text,lesson_id text,video_revision text,classroom_id text,scenes jsonb,points jsonb,coverage jsonb,status text,extractor_hash text,primary key(course_id,lesson_id,video_revision));
CREATE TABLE student.student_sessions(session_key text,user_id text,course_id text,publication_id text,lesson_id text,classroom_id text,snapshot jsonb,revoked_at timestamptz,last_active_at timestamptz,ended_at timestamptz,publication_version int);
CREATE TABLE student.playback_progress(session_key text,user_id text,course_id text,publication_id text,classroom_id text,scene_id text);
CREATE TABLE student.knowledge_mastery(session_key text,user_id text,course_id text,publication_id text,knowledge_point_id text,stars int,status text);
CREATE TABLE student.after_class_reports(session_key text,user_id text,course_id text,publication_id text,teacher_summary text,report_kind text,created_at timestamptz);
CREATE TABLE student.student_messages(session_key text,user_id text,course_id text,publication_id text,role text,phase text,content text,seq int,created_at timestamptz);
