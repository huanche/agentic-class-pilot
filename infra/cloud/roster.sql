-- Run in the existing platform DB. No session credentials or personal details.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT json_build_object('kind','user','id',id,'role',CASE WHEN is_superuser THEN 'admin' ELSE role END)
FROM public."user" WHERE is_active AND (is_superuser OR role IN ('teacher','student'));
SELECT json_build_object('kind','course','id',c.id,'owner',c.owner_id,'title',c.title,'created',c.created_at,
  'archived',coalesce(t.status='archived' OR t.payload->>'deletedAt' IS NOT NULL,false))
FROM public.course c LEFT JOIN public.teacher_course_link l ON c.id=l.course_id
LEFT JOIN teacher.mentra_courses t ON t.id=l.external_course_id AND t.teacher_id=c.owner_id::text;
SELECT json_build_object('kind','member','course',course_id,'user',student_id) FROM public.enrollment;
-- Only currently referenced, supported materials with a verified owner and content digest.
SELECT json_build_object('kind','file','key',f.storage_key,'name',f.file_name,'course',c.id,
 'owner',c.owner_id,'sha',f.sha256,'size',f.size_bytes,'created',f.created_at,
 'data',replace(encode(f.bytes,'base64'),chr(10),''))
FROM teacher.mentra_courses t JOIN public.teacher_course_link l ON t.id=l.external_course_id
JOIN public.course c ON c.id=l.course_id AND t.teacher_id=c.owner_id::text
CROSS JOIN LATERAL jsonb_array_elements(t.payload->'materials') m
JOIN teacher.mentra_course_material_files f ON f.course_id=t.id AND f.material_id=m->>'id'
AND f.storage_key=m->>'storageKey' AND f.sha256=m->>'sha256'
WHERE m->>'teacherId'=t.teacher_id AND m->>'courseId'=t.id
AND t.status IN ('active','draft') AND t.payload->>'deletedAt' IS NULL
AND f.file_name ~* '\.(pptx|pdf|docx|txt|md)$' AND f.size_bytes BETWEEN 1 AND 67108864;
SELECT json_build_object('kind','end');
COMMIT;
