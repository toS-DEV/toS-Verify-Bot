const session = require('express-session');
const db = require('./database');

/**
 * better-sqlite3（既存DB）を使ったセッションストア。
 * MemoryStore は再起動で全セッションが消え、メモリリークの警告も出るため置き換える。
 * sessions テーブルは db/schema.sql で作成される。
 */
class SqliteSessionStore extends session.Store {
  constructor() {
    super();
    // 期限切れセッションの定期掃除（プロセスを生かし続けないよう unref）
    this.cleanupTimer = setInterval(() => {
      try {
        db.deleteExpiredSessions(Date.now());
      } catch (e) {
        console.error('[session] 期限切れセッションの削除に失敗:', e.message);
      }
    }, 60 * 60 * 1000);
    this.cleanupTimer.unref();
  }

  static expiresAt(sess) {
    const cookie = (sess && sess.cookie) || {};
    if (cookie.expires) {
      const t = new Date(cookie.expires).getTime();
      if (Number.isFinite(t)) return t;
    }
    if (typeof cookie.maxAge === 'number') {
      return Date.now() + cookie.maxAge;
    }
    return Date.now() + 30 * 60 * 1000;
  }

  get(sid, callback) {
    try {
      const row = db.getSession(sid);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) {
        db.destroySession(sid);
        return callback(null, null);
      }
      return callback(null, JSON.parse(row.data));
    } catch (e) {
      return callback(e);
    }
  }

  set(sid, sess, callback) {
    try {
      db.setSession(sid, JSON.stringify(sess), SqliteSessionStore.expiresAt(sess));
      if (callback) callback(null);
    } catch (e) {
      if (callback) callback(e);
    }
  }

  destroy(sid, callback) {
    try {
      db.destroySession(sid);
      if (callback) callback(null);
    } catch (e) {
      if (callback) callback(e);
    }
  }

  touch(sid, sess, callback) {
    try {
      db.touchSession(sid, SqliteSessionStore.expiresAt(sess));
      if (callback) callback(null);
    } catch (e) {
      if (callback) callback(e);
    }
  }
}

module.exports = SqliteSessionStore;
