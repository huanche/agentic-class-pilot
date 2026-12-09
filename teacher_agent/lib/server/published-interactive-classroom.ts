import { createHash, randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Action } from '@/lib/types/action';
import {
  CLASSROOMS_DIR,
  readClassroom,
  writeJsonFileAtomic,
  type PersistedClassroomData,
} from './classroom-storage';
import { readVideoPlan, videoPath, videoPointer } from './classroom-video';

const snapshotPath = (id: string) => path.join(CLASSROOMS_DIR, id, 'published-interactive.json');
const legacySnapshotPath = (id: string) =>
  path.join(CLASSROOMS_DIR, id, 'published-legacy-interactive.json');

async function pinNarration(id: string, action: Action): Promise<Action> {
  if (action.type !== 'speech' || !('audioUrl' in action) || typeof action.audioUrl !== 'string')
    return action;
  const sourcePath = new URL(action.audioUrl, 'http://localhost').pathname;
  const prefix = '/api/classroom-media/' + id + '/audio/';
  if (!sourcePath.startsWith(prefix)) return action;
  const filename = sourcePath.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+\.(mp3|wav|ogg|aac)$/i.test(filename)) return action;
  const dir = path.join(CLASSROOMS_DIR, id, 'audio');
  const bytes = await readFile(path.join(dir, filename));
  const snapshot =
    'published_' + createHash('sha256').update(bytes).digest('hex') + path.extname(filename);
  const target = path.join(dir, snapshot);
  const staged = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, bytes);
    await rename(staged, target);
  } finally {
    await unlink(staged).catch(() => undefined);
  }
  const pinned = { ...action, audioUrl: prefix + snapshot };
  return pinned;
}

export async function publishInteractiveClassroom(id: string) {
  const classroom = await readClassroom(id);
  if (!classroom || !classroom.scenes.length) throw new Error('互动课件还未准备好，无法发布');
  const scenes = [];
  for (const scene of classroom.scenes) {
    const actions = [];
    for (const action of scene.actions ?? []) actions.push(await pinNarration(id, action));
    scenes.push({ ...scene, actions });
  }
  await writeJsonFileAtomic(snapshotPath(id), { ...classroom, scenes });
}

async function readInteractiveSnapshot(filename: string) {
  try {
    const document = await readFile(filename, 'utf8');
    return JSON.parse(document) as PersistedClassroomData;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Serve the same published lesson to the classroom player and platform bridge. */
export async function readStudentClassroom(id: string): Promise<PersistedClassroomData | null> {
  const published =
    (await readInteractiveSnapshot(snapshotPath(id))) ??
    (await readInteractiveSnapshot(legacySnapshotPath(id)));
  if (published) return published;

  // Reuse the snapshot pinned by the previous MP4 publishing workflow.
  const pointer = await videoPointer(id, 'published');
  const video = pointer && (await readVideoPlan(id, pointer.version));
  if (!video) return readClassroom(id);

  const dir = path.join(CLASSROOMS_DIR, id, 'audio');
  await mkdir(dir, { recursive: true });
  const clips = new Map(video.clips.map((clip) => [clip.sceneId, clip]));
  const scenes = await Promise.all(
    video.scenes.map(async (scene) => {
      const clip = clips.get(scene.id);
      if (!clip) return scene;
      const actions = await Promise.all(
        (scene.actions ?? []).map(async (action) => {
          const file = action.type === 'speech' && clip.audio[action.id]?.file;
          if (!file || !/^[a-f0-9]{64}\.(mp3|wav|ogg|aac)$/.test(file)) return action;
          const name = 'published_' + file;
          const target = path.join(dir, name);
          const staged = target + '.' + randomUUID() + '.tmp';
          try {
            const exists = await access(target).then(
              () => true,
              () => false,
            );
            if (!exists) {
              await copyFile(videoPath(id, 'assets', file), staged);
              await rename(staged, target);
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return action;
            throw error;
          } finally {
            await unlink(staged).catch(() => undefined);
          }
          return { ...action, audioUrl: `/api/classroom-media/${id}/audio/${name}` };
        }),
      );
      return { ...scene, actions };
    }),
  );
  const classroom = {
    id,
    stage: video.stage,
    scenes,
    createdAt: new Date(video.createdAt).toISOString(),
  };
  await writeJsonFileAtomic(legacySnapshotPath(id), classroom);
  return classroom;
}
