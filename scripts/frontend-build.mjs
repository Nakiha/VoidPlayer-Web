import { mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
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
    // mkdtemp appends six alphanumerics. Only the exclusive writer can
    // reclaim a stage left by a crash. Keep unrelated files and links intact.
    const directory = path.resolve(scratch);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^candidate-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const orphan = path.resolve(directory, entry.name);
      if (path.dirname(orphan) === directory) await rm(orphan, { recursive: true, force: true });
    }
    const stage = await mkdtemp(path.join(directory, 'candidate-'));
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
