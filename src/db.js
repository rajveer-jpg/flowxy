import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const dataDirectory = new URL('../data/', import.meta.url);

export function openDeskDatabase(filename) {
  if (filename === undefined) {
    mkdirSync(dataDirectory, { recursive: true });
    filename = new URL('desk.sqlite', dataDirectory);
  }

  const connection = new DatabaseSync(filename);
  try {
    connection.exec(`
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS staff (
        username TEXT PRIMARY KEY,
        salt BLOB NOT NULL CHECK (length(salt) = 16),
        digest BLOB NOT NULL CHECK (length(digest) = 64)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS snapshots (
        store_key TEXT PRIMARY KEY,
        json TEXT NOT NULL CHECK (json_valid(json))
      ) STRICT;
    `);

    const findStaff = connection.prepare('SELECT username, salt, digest FROM staff WHERE username = ?');
    const insertStaff = connection.prepare(`
      INSERT INTO staff (username, salt, digest) VALUES (?, ?, ?)
      ON CONFLICT (username) DO NOTHING
    `);
    const updateStaff = connection.prepare('UPDATE staff SET salt = ?, digest = ? WHERE username = ?');
    const deleteStaff = connection.prepare('DELETE FROM staff WHERE username = ?');
    const findSnapshot = connection.prepare('SELECT json FROM snapshots WHERE store_key = ?');
    const upsertSnapshot = connection.prepare(`
      INSERT INTO snapshots (store_key, json) VALUES (?, ?)
      ON CONFLICT (store_key) DO UPDATE SET json = excluded.json
    `);

    return {
      getStaff(username) {
        return findStaff.get(username);
      },
      addStaff(username, salt, digest) {
        return insertStaff.run(username, salt, digest).changes === 1;
      },
      resetStaff(username, salt, digest) {
        return updateStaff.run(salt, digest, username).changes === 1;
      },
      removeStaff(username) {
        return deleteStaff.run(username).changes === 1;
      },
      getSnapshot(storeKey) {
        const row = findSnapshot.get(storeKey);
        return row ? JSON.parse(row.json) : null;
      },
      saveSnapshot(storeKey, snapshot) {
        upsertSnapshot.run(storeKey, JSON.stringify(snapshot));
      },
      close() {
        connection.close();
      },
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}
