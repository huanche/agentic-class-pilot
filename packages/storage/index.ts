import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config/index';
import { db, sql, one, hash, randomUUID, type Tx } from '../database/index';
import { requireThat, Failure } from '../contracts/index';
const Bucket = process.env.S3_BUCKET;
const s3 = Bucket
  ? new S3Client({
      endpoint: process.env.S3_ENDPOINT || undefined,
      region: process.env.AWS_REGION || 'us-east-1',
      forcePathStyle: true,
    })
  : null;
export async function store(course: string, kind: string, mime: string, bytes: Buffer) {
  const sha = hash(bytes),
    key = course + '/' + kind + '/' + sha;
  if (s3) await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: bytes, ContentType: mime }));
  else {
    const dir = join(config.root, course, kind);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, randomUUID() + '.part');
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, join(dir, sha));
    } finally {
      await rm(tmp, { force: true });
    }
  }
  return { course, kind, mime, sha, size: bytes.length };
}
export async function index(tx: Tx, a: Awaited<ReturnType<typeof store>>) {
  return (
    await one(
      tx,
      sql`insert into asset(course_id,sha,kind,size,mime)values(${a.course},${a.sha},${a.kind},${a.size},${a.mime})on conflict(course_id,sha,kind) do update set mime=excluded.mime returning id`,
    )
  ).id as string;
}
export async function read(id: string, course: string, tx: Tx = db) {
  const file = await one(tx, sql`select * from asset where id=${id} and course_id=${course}`);
  requireThat(file);
  const key = course + '/' + file.kind + '/' + file.sha;
  const data =
    file.kind === 'legacy_material'
      ? (
          await one(
            tx,
            sql`select f.bytes from teacher.mentra_course_material_files f
 join pilot.legacy_ref r on r.source='teacher.mentra_course_material_files' and r.source_key=f.storage_key and r.data_hash=f.sha256 and r.course_id::text=f.course_id
 where r.course_id=${course} and r.data_hash=${file.sha} limit 1`,
          )
        )?.bytes
      : s3
        ? Buffer.from(
            await (
              await s3.send(new GetObjectCommand({ Bucket, Key: key }))
            ).Body!.transformToByteArray(),
          )
        : await readFile(join(config.root, key));
  if (!Buffer.isBuffer(data) || hash(data) !== file.sha || data.length !== Number(file.size))
    throw new Failure('CORRUPT_FILE');
  return { data, mime: file.mime as string };
}
