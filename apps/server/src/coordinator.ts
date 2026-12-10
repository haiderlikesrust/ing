import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One server at a time may own the database. During an update the new version starts while the old one
 * is still serving (Docker Swarm "start-first"), so the two overlap for a moment on the same data volume.
 *
 * The lock is an exclusive SQLite transaction held open on a small file next to the database. The
 * operating system drops it the moment the owning process exits, even if it is killed, so a crashed
 * server never leaves a stale lock behind. It works between containers that share a local volume on one
 * host; it does not work on network storage.
 */
export function createLock(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  let handle: DatabaseSync | undefined;
  return {
    /** True once this process holds the lock. Returns at once; call it again to retry. */
    tryAcquire(): boolean {
      if (handle) return true;
      const db = new DatabaseSync(file, { timeout: 0 });
      try {
        db.exec('BEGIN EXCLUSIVE');
        handle = db;
        return true;
      } catch (e: any) {
        db.close();
        if (e?.errcode === 5 || /locked|busy/i.test(String(e?.message))) return false;
        throw e;
      }
    },
    release() {
      if (!handle) return;
      try {
        handle.exec('ROLLBACK');
      } finally {
        handle.close();
        handle = undefined;
      }
    },
  };
}
