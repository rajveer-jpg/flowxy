import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { openDeskDatabase } from './db.js';

const deriveDigest = promisify(scrypt);
const digestLength = 64;
const unknownAccount = { salt: randomBytes(16), digest: randomBytes(digestLength) };
const loginWindow = 5 * 60 * 1000;
const loginLimit = 5;
const sessionSeconds = 8 * 60 * 60;

function normalizeUsername(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) return null;
  return value.toLowerCase();
}

function requireUsername(value) {
  const username = normalizeUsername(value);
  if (!username) {
    throw new Error('Use 1 to 64 ASCII letters, digits, dots, underscores, or hyphens. Start with a letter or digit.');
  }
  return username;
}

export async function manageStaff(database, action, value, chosenPassword) {
  const username = requireUsername(value);
  if (action === 'remove') {
    if (!database.removeStaff(username)) throw new Error('Staff account does not exist.');
    return { username };
  }
  if (action !== 'create' && action !== 'reset') throw new Error('Unknown staff action.');

  if (chosenPassword !== undefined && (typeof chosenPassword !== 'string' ||
    chosenPassword.length < 12 || chosenPassword.length > 256 || !chosenPassword.trim() || /[\r\n]/.test(chosenPassword))) {
    throw new Error('Choose a password of 12 to 256 characters.');
  }
  const password = chosenPassword ?? randomBytes(24).toString('base64url');
  const salt = randomBytes(16);
  const digest = await deriveDigest(password, salt, digestLength);

  if (action === 'create') {
    if (!database.addStaff(username, salt, digest)) throw new Error('Staff account already exists.');
  } else {
    if (!database.resetStaff(username, salt, digest)) throw new Error('Staff account does not exist.');
  }
  return { username, password };
}

export function readSessionToken(cookie = '', { secure = false } = {}) {
  const pattern = secure ? /(?:^|;\s*)__Host-flowxy_session=([A-Za-z0-9_-]{43})(?:;|$)/ :
    /(?:^|;\s*)sumi_session=([A-Za-z0-9_-]{43})(?:;|$)/;
  return pattern.exec(cookie)?.[1];
}

export function sessionCookie(token = '', { secure = false } = {}) {
  const name = secure ? '__Host-flowxy_session' : 'sumi_session';
  const maxAge = token ? sessionSeconds : 0;
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function createStaffAuth(database, now = Date.now) {
  const sessions = new Map();
  const attempts = new Map();
  let pendingChecks = 0;

  function credentialsAreCurrent({ username, salt }) {
    const account = database.getStaff(username);
    return account && Buffer.from(salt).equals(account.salt);
  }

  return {
    async login(username, password, previousToken) {
      if (pendingChecks >= loginLimit) return { retryAfter: 1 };
      const timestamp = now();
      for (const [key, accountAttempts] of attempts) {
        for (const attempt of accountAttempts) {
          if (attempt.timestamp + loginWindow <= timestamp) accountAttempts.delete(attempt);
        }
        if (!accountAttempts.size) attempts.delete(key);
      }
      const normalized = normalizeUsername(username);
      const account = normalized && database.getStaff(normalized);
      const key = account?.username ?? null;
      const accountAttempts = attempts.get(key) ?? new Set();
      if (accountAttempts.size >= loginLimit) {
        const oldest = accountAttempts.values().next().value;
        return { retryAfter: Math.ceil((oldest.timestamp + loginWindow - timestamp) / 1000) };
      }

      const attempt = { timestamp };
      accountAttempts.add(attempt);
      attempts.set(key, accountAttempts);
      pendingChecks++;
      try {
        const { salt, digest } = account || unknownAccount;
        const candidate = await deriveDigest(password, salt, digestLength);
        if (!timingSafeEqual(candidate, digest) || !account || !credentialsAreCurrent(account)) return {};
        accountAttempts.delete(attempt);
      } finally {
        pendingChecks--;
      }

      const issuedAt = now();
      for (const [token, session] of sessions) {
        if (session.expiresAt <= issuedAt) sessions.delete(token);
      }
      sessions.delete(previousToken);
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, {
        username: account.username,
        salt: account.salt,
        expiresAt: issuedAt + sessionSeconds * 1000,
      });
      return { token, username: account.username };
    },
    authorize(token) {
      const session = sessions.get(token);
      if (!session) return null;
      if (session.expiresAt <= now() || !credentialsAreCurrent(session)) {
        sessions.delete(token);
        return null;
      }
      return session.username;
    },
    logout(token) {
      sessions.delete(token);
    },
  };
}

async function promptPassword() {
  const mutedOutput = new Writable({ write(chunk, encoding, callback) { callback(); } });
  const reader = createInterface({ input: process.stdin, output: mutedOutput, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  reader.once('SIGINT', () => cancel.abort());
  reader.once('close', () => cancel.abort());
  try {
    process.stdout.write('Password (12 to 256 characters): ');
    const password = await reader.question('', { signal: cancel.signal });
    process.stdout.write('\nConfirm password: ');
    const confirmation = await reader.question('', { signal: cancel.signal });
    if (password !== confirmation) throw new Error('Passwords did not match.');
    return password;
  } catch (error) {
    if (cancel.signal.aborted) throw new Error('Password entry cancelled.');
    throw error;
  } finally {
    reader.close();
    process.stdout.write('\n');
  }
}

async function runStaffCommand(args) {
  let action;
  let username;
  const custom = ['--password', '--reset-password'].includes(args[0]);
  if (args.length === 1 && !args[0].startsWith('-')) {
    action = 'create';
    [username] = args;
  } else if (args.length === 2 && (custom || ['--reset', '--remove'].includes(args[0]))) {
    action = args[0] === '--password' ? 'create' : args[0] === '--reset-password' ? 'reset' : args[0].slice(2);
    username = args[1];
  } else {
    throw new Error('Usage\n  npm run staff -- --password <username>\n  npm run staff -- <username>\n  npm run staff -- --reset-password <username>\n  npm run staff -- --reset <username>\n  npm run staff -- --remove <username>');
  }

  requireUsername(username);
  if (action !== 'remove' && (!process.stdout.isTTY || (custom && !process.stdin.isTTY))) {
    throw new Error('Run this command in a private interactive terminal without redirecting its output.');
  }

  const password = custom ? await promptPassword() : undefined;
  const database = openDeskDatabase();
  try {
    const staff = await manageStaff(database, action, username, password);
    if (action === 'remove') {
      process.stdout.write(`Removed ${staff.username}.\n`);
    } else if (custom) {
      process.stdout.write(`Saved password for ${staff.username}.\n`);
    } else {
      process.stdout.write(`Generated password for ${staff.username}\n${staff.password}\n`);
    }
  } finally {
    database.close();
  }
}

if (import.meta.main) {
  try {
    await runStaffCommand(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
