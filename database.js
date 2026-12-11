const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// DBファイルのパスを指定
const dbPath = path.join(__dirname, 'db', 'data.sqlite');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

// schema.sql からテーブル定義を読み込んで実行
const schemaPath = path.join(__dirname, 'db', 'schema.sql');
const schemaSql = fs.readFileSync(schemaPath, 'utf8');
db.exec(schemaSql);

/**
 * 参加時（再参加含む）に呼ぶ。既存レコードがあってもリセットする。
 */
function upsertJoin(discordId, guildId, username, welcomeMessageId = null) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO members (discord_id, guild_id, username, joined_at, wrong_streak, cooldown_until, welcome_message_id, updated_at)
    VALUES (@discordId, @guildId, @username, @now, 0, 0, @welcomeMessageId, @now)
    ON CONFLICT(discord_id) DO UPDATE SET
      guild_id = @guildId,
      username = @username,
      joined_at = @now,
      wrong_streak = 0,
      cooldown_until = 0,
      welcome_message_id = COALESCE(@welcomeMessageId, welcome_message_id),
      updated_at = @now
  `).run({ discordId, guildId, username, welcomeMessageId, now });
}

function getMember(discordId) {
  return db.prepare(`SELECT * FROM members WHERE discord_id = ?`).get(discordId);
}

function setAssignedQuestions(discordId, questionIds) {
  const jsonStr = questionIds ? JSON.stringify(questionIds) : null;
  const now = Date.now();
  db.prepare(`
    UPDATE members 
    SET assigned_questions = ?, updated_at = ? 
    WHERE discord_id = ?
  `).run(jsonStr, now, discordId);
}

function incrementWrongStreak(discordId) {
  db.prepare(`UPDATE members SET wrong_streak = wrong_streak + 1, updated_at = ? WHERE discord_id = ?`)
    .run(Date.now(), discordId);
  return getMember(discordId).wrong_streak;
}

function resetWrongStreak(discordId) {
  db.prepare(`UPDATE members SET wrong_streak = 0, updated_at = ? WHERE discord_id = ?`)
    .run(Date.now(), discordId);
}

function setCooldown(discordId, untilTimestampMs) {
  db.prepare(`UPDATE members SET cooldown_until = ?, updated_at = ? WHERE discord_id = ?`)
    .run(untilTimestampMs, Date.now(), discordId);
}

function getPendingOlderThan(cutoffTimestampMs) {
  return db.prepare(`SELECT * FROM members WHERE joined_at < ?`)
    .all(cutoffTimestampMs);
}

function deleteMember(discordId) {
  db.prepare(`DELETE FROM members WHERE discord_id = ?`).run(discordId);
}

// ---- セッションストア用 ----
function getSession(sid) {
  return db.prepare(`SELECT data, expires_at FROM sessions WHERE sid = ?`).get(sid);
}

function setSession(sid, data, expiresAt) {
  db.prepare(`
    INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at
  `).run(sid, data, expiresAt);
}

function destroySession(sid) {
  db.prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
}

function touchSession(sid, expiresAt) {
  db.prepare(`UPDATE sessions SET expires_at = ? WHERE sid = ?`).run(expiresAt, sid);
}

function deleteExpiredSessions(now) {
  db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(now);
}

module.exports = {
  upsertJoin,
  getMember,
  setAssignedQuestions,
  incrementWrongStreak,
  resetWrongStreak,
  setCooldown,
  getPendingOlderThan,
  deleteMember,
  getSession,
  setSession,
  destroySession,
  touchSession,
  deleteExpiredSessions,
};
