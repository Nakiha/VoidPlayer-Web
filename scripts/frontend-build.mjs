import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

async function exists(file) {
  try { await stat(file); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

/** Each build target has a dedicated, empty SQLite file. The OS releases the
 * exclusive lock even after a crash, without timeout guesses or PID reuse. */
export async function stageFrontend(target, scratch, build) {
  await mkdir(scratch, { recursive: true });
  await mkdir(path.dirname(target), { recursive: true });
  const guard = new DatabaseSync(path.join(scratch, 'build.sqlite'));
  try {
    try { guard.exec('BEGIN EXCLUSIVE'); }
    catch (error) {
      if (error.errcode === 5) throw new Error('Frontend build in progress for ' + target, { cause: error });
      throw error;
    }
    const previous = path.join(scratch, 'previous');
    if (await exists(previous)) {
      if (await exists(target)) await rm(previous, { recursive: true });
      else await rename(previous, target);
    }
    const stage = await mkdtemp(path.join(scratch, 'candidate-'));
    try {
      await build(stage);
      const existed = await exists(target);
      if (existed) await rename(target, previous);
      try { await rename(stage, target); }
      catch (error) { if (existed) await rename(previous, target); throw error; }
      if (existed) await rm(previous, { recursive: true });
    } finally { await rm(stage, { recursive: true, force: true }); }
  } finally { guard.close(); }
}
