/**
 * Accounts: per-person sign-in, sessions and team management.
 *
 * - Passwords are scrypt-hashed (config.hashPassword).
 * - Sign-in returns a random 32-byte session token in an HttpOnly cookie;
 *   only its SHA-256 is stored, so a leaked database can't be replayed.
 * - Roles: 'owner' (manages keys, settings, connected apps and the team) and
 *   'staff' (everything else). There is always at least one active owner.
 * - New or reset accounts get a temporary password and must change it first.
 * - Upgrade path: while no accounts exist, the old shared password
 *   (APP_PASSWORD env or the hash set during first-run setup) signs the first
 *   person in as owner with the username they type, then that password retires.
 */
const crypto = require('crypto');
const config = require('./config');

const COOKIE = 'opsai_session';
const SESSION_DAYS = 30;
const MIN_PASSWORD = 10;
const USERNAME_RE = /^[a-z0-9._-]{2,32}$/;
const ROLES = ['owner', 'staff'];
const TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const normUsername = (u) => String(u || '').trim().toLowerCase();

/** Readable one-time password like "k7qm-4pzx-r2wn". */
function tempPassword() {
  const g = () => Array.from({ length: 4 }, () => TEMP_ALPHABET[crypto.randomInt(TEMP_ALPHABET.length)]).join('');
  return `${g()}-${g()}-${g()}`;
}

/** What the browser may see about a user (never the hash). */
const publicUser = (u) => u && ({ id: u.id, name: u.name, username: u.username, role: u.role, active: u.active !== false,
  mustChangePassword: !!u.mustChangePassword, created: u.created });

function checkPassword(pw) {
  if (String(pw || '').length < MIN_PASSWORD) throw new HttpError(400, `Password must be at least ${MIN_PASSWORD} characters`);
}
function checkUsername(u) {
  if (!USERNAME_RE.test(u)) throw new HttpError(400, 'Username: 2–32 characters, lowercase letters, numbers, dot, dash or underscore');
}

/** Parse the session token out of the Cookie header. */
function tokenFrom(req) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  return m ? m[1] : null;
}

/** Set-Cookie value. Secure when the request came in over HTTPS (always true on Render). */
function cookie(req, token, maxAgeSec) {
  const https = String(req.headers['x-forwarded-proto'] || '').startsWith('https') || req.socket.encrypted;
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${https ? '; Secure' : ''}`;
}

/**
 * @param o store, legacy: () => ({ envPassword, hash }) for the pre-accounts shared password
 */
function createAccounts({ store, legacy }) {
  /** Count active owners, to protect the last one. */
  async function activeOwners() {
    return (await store.listUsers()).filter((u) => u.role === 'owner' && u.active !== false).length;
  }

  async function startSession(req, user) {
    const token = crypto.randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
    await store.addSession({ tokenHash: sha(token), userId: user.id, expires });
    return cookie(req, token, SESSION_DAYS * 86400);
  }

  async function createUser({ name, username, role, password, mustChangePassword }) {
    const u = normUsername(username);
    checkUsername(u);
    if (!ROLES.includes(role)) throw new HttpError(400, 'Role must be owner or staff');
    const user = { id: crypto.randomUUID(), name: String(name || u).trim().slice(0, 80) || u, username: u, role, active: true,
      passwordHash: config.hashPassword(password), mustChangePassword: !!mustChangePassword, created: new Date().toISOString() };
    try { return await store.addUser(user); }
    catch (e) { if (e.code === 'DUPLICATE') throw new HttpError(409, 'That username is already taken'); throw e; }
  }

  return {
    COOKIE,
    MIN_PASSWORD,

    /** True while no accounts exist but the old shared password does (upgrade path). */
    async legacyUpgradeAvailable() {
      const l = legacy();
      return (await store.countUsers()) === 0 && !!(l.envPassword || l.hash);
    },
    hasUsers: async () => (await store.countUsers()) > 0,

    /** First-run setup: create the first owner and sign them in. Caller checks the setup code. */
    async setupOwner(req, { name, username, password }) {
      if (await store.countUsers()) throw new HttpError(409, 'Setup is already done. Sign in instead.');
      checkPassword(password);
      const user = await createUser({ name, username, role: 'owner', password });
      return { user: publicUser(user), setCookie: await startSession(req, user) };
    },

    /** Sign in. Returns { user, setCookie, upgraded }. Throws HttpError(401) on bad credentials. */
    async login(req, { username, password }) {
      const u = normUsername(username);
      if (!u || !password) throw new HttpError(400, 'Enter your username and password');
      if (await this.legacyUpgradeAvailable()) {
        const l = legacy();
        const ok = (l.envPassword && crypto.timingSafeEqual(Buffer.from(sha(password)), Buffer.from(sha(l.envPassword))))
          || (l.hash && config.verifyPassword(password, l.hash));
        if (!ok) throw new HttpError(401, 'Wrong username or password');
        checkUsername(u);
        const user = await createUser({ name: u, username: u, role: 'owner', password });
        await l.retire();
        return { user: publicUser(user), setCookie: await startSession(req, user), upgraded: true };
      }
      const user = await store.getUserByUsername(u);
      // Verify against a dummy hash when the user doesn't exist, so timing doesn't reveal valid usernames.
      const ok = config.verifyPassword(password, user ? user.passwordHash : DUMMY_HASH);
      if (!user || !ok || user.active === false) throw new HttpError(401, 'Wrong username or password');
      return { user: publicUser(user), setCookie: await startSession(req, user) };
    },

    /** The signed-in user for this request, or null. */
    async resolve(req) {
      const token = tokenFrom(req);
      if (!token) return null;
      const sess = await store.getSession(sha(token));
      if (!sess || Date.parse(sess.expires) < Date.now()) return null;
      const user = await store.getUser(sess.userId);
      return user && user.active !== false ? user : null;
    },

    async logout(req) {
      const token = tokenFrom(req);
      if (token) await store.deleteSession(sha(token));
      return cookie(req, '', 0);
    },

    /** Change your own password; signs out your other devices. */
    async changePassword(req, user, { current, next }) {
      if (!config.verifyPassword(current, user.passwordHash)) throw new HttpError(400, 'Current password is wrong');
      checkPassword(next);
      if (current === next) throw new HttpError(400, 'Pick a password different from the current one');
      await store.updateUser(user.id, { passwordHash: config.hashPassword(next), mustChangePassword: false });
      await store.deleteUserSessions(user.id);
      const fresh = await store.getUser(user.id);
      return { user: publicUser(fresh), setCookie: await startSession(req, fresh) };
    },

    // ---- owner-only team management ----
    async list() { return (await store.listUsers()).map(publicUser); },

    async add({ name, username, role }) {
      const temp = tempPassword();
      const user = await createUser({ name, username, role: role || 'staff', password: temp, mustChangePassword: true });
      return { user: publicUser(user), tempPassword: temp };
    },

    async update(actor, id, { name, role, active }) {
      const target = await store.getUser(id);
      if (!target) throw new HttpError(404, 'No such person');
      const patch = {};
      if (name !== undefined) patch.name = String(name).trim().slice(0, 80) || target.name;
      if (role !== undefined) { if (!ROLES.includes(role)) throw new HttpError(400, 'Role must be owner or staff'); patch.role = role; }
      if (active !== undefined) patch.active = !!active;
      const losesOwner = target.role === 'owner' && target.active !== false && (patch.role === 'staff' || patch.active === false);
      if (losesOwner && target.id === actor.id) throw new HttpError(400, "You can't remove your own owner access. Ask another owner.");
      if (losesOwner && (await activeOwners()) <= 1) throw new HttpError(400, 'There must always be at least one active owner');
      const user = await store.updateUser(id, patch);
      if (patch.active === false || patch.role) await store.deleteUserSessions(id);
      return publicUser(user);
    },

    async resetPassword(actor, id) {
      const target = await store.getUser(id);
      if (!target) throw new HttpError(404, 'No such person');
      if (target.id === actor.id) throw new HttpError(400, 'Use Change password for your own account');
      const temp = tempPassword();
      await store.updateUser(id, { passwordHash: config.hashPassword(temp), mustChangePassword: true });
      await store.deleteUserSessions(id);
      return { tempPassword: temp };
    },
  };
}

const DUMMY_HASH = config.hashPassword(crypto.randomBytes(16).toString('hex'));

module.exports = { createAccounts, HttpError, publicUser, tempPassword, COOKIE, MIN_PASSWORD };
