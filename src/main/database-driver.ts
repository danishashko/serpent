import Database from 'better-sqlite3';
import path from 'path';
import { app } from 'electron';

export function openDatabase(dataPath?: string): Database.Database {
  return new Database(dataPath || path.join(app.getPath('userData'), 'serpent.db'));
}
