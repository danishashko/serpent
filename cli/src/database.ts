import { DatabaseSync } from 'node:sqlite';

// The shared query layer needs two helpers provided by the desktop SQLite driver.
class CrawlDatabase extends DatabaseSync {
  pragma(statement: string): void {
    this.exec('PRAGMA ' + statement);
  }

  transaction<A extends unknown[], R>(run: (...args: A) => R) {
    return (...args: A): R => {
      this.exec('BEGIN');
      try {
        const result = run(...args);
        this.exec('COMMIT');
        return result;
      } catch (error) {
        this.exec('ROLLBACK');
        throw error;
      }
    };
  }
}

export function openDatabase() {
  return new CrawlDatabase(':memory:');
}
