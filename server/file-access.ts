/** Serialize readers and replacement/removal of the same owned file. Release
 * the slot only after the actual handles have closed, even on failure. */
export class FileAccess {
  private pending = new Map<string, Promise<void>>();

  async run<T>(file: string, action: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(file) ?? Promise.resolve()).then(action);
    const drained = result.then(() => {}, () => {});
    this.pending.set(file, drained);
    try { return await result; }
    finally { if (this.pending.get(file) === drained) this.pending.delete(file); }
  }
}

// External readers can briefly deny access on Windows. Use only for operations
// safe to repeat on a sharing violation, never to retry a partial append.
export async function retryBusyFile<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await action(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      await new Promise(resolve => setTimeout(resolve, 4 << attempt));
    }
  }
}
