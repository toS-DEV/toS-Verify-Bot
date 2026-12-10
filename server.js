const express = require('express');
const session = require('express-session');
const path = require('path');
const crypto = require('crypto');
const db = require('./database');
const { pickRandomQuestions, getQuestionsByIds } = require('./questions');

function createServer(discordActions) {
  const {
    grantVerifiedRole,
    hasUnverifiedRole,
    hasVerifiedRole,
  } = discordActions;

  const {
    DISCORD_CLIENT_ID,
    DISCORD_CLIENT_SECRET,
    DISCORD_REDIRECT_URI,
    SESSION_SECRET,
    TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET_KEY,
    GUILD_ID,
    COOLDOWN_MINUTES = '1',
    MAX_WRONG_STREAK = '3',
    QUIZ_QUESTION_COUNT = '3',
  } = process.env;

  if (!SESSION_SECRET) {
    throw new Error('SESSION_SECRET が設定されていません');
  }

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.disable('x-powered-by');
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 1000 * 60 * 30, // 30分
      httpOnly: true,
      sameSite: 'lax',
      // HTTPSで公開している場合のみ Secure を付ける（ローカル開発を壊さないため）
      secure: typeof DISCORD_REDIRECT_URI === 'string'
        && DISCORD_REDIRECT_URI.startsWith('https://'),
    },
  }));

  function requireLogin(req, res, next) {
    if (!req.session.discordUser) {
      return res.redirect('/');
    }
    next();
  }

  function csrfToken(req) {
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    return req.session.csrfToken;
  }

  function verifyCsrf(req, res, next) {
    const sent = req.body && req.body._csrf;
    const expected = req.session.csrfToken;
    const ok = typeof sent === 'string'
      && typeof expected === 'string'
      && sent.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
    if (!ok) {
      return res.status(403).send('不正なリクエストです。最初からやり直してください。');
    }
    next();
  }

  // ---- トップページ ----
  app.get('/', (req, res) => {
    res.render('login', { loggedIn: !!req.session.discordUser });
  });

  // ---- OAuth2: Discordへリダイレクト ----
  app.get('/auth/discord', (req, res) => {
    const state = crypto.randomBytes(32).toString('hex');
    req.session.oauthState = state;
    const params = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      redirect_uri: DISCORD_REDIRECT_URI,
      response_type: 'code',
      scope: 'identify',
      prompt: 'consent',
      state,
    });

    const targetUrl = `https://discord.com/oauth2/authorize?${params.toString()}`;
    
    res.redirect(targetUrl);
  });

  // ---- OAuth2: コールバック ----
  app.get('/auth/discord/callback', async (req, res) => {
    const { code, state } = req.query;
    const expectedState = req.session.oauthState;
    delete req.session.oauthState;
    const stateOk = typeof state === 'string'
      && typeof expectedState === 'string'
      && state.length === expectedState.length
      && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState));
    if (!code || !stateOk) {
      return res.status(400).send('認証コードがありません。最初からやり直してください。');
    }

    try {
      const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: DISCORD_CLIENT_ID,
          client_secret: DISCORD_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code,
          redirect_uri: DISCORD_REDIRECT_URI,
        }),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        console.error('[oauth] token exchange failed:', errText);
        return res.status(400).send('認証に失敗しました。もう一度お試しください。');
      }

      const tokenData = await tokenRes.json();

      const userRes = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userRes.ok) {
        console.error('[oauth] user fetch failed:', userRes.status);
        return res.status(400).send('認証に失敗しました。もう一度お試しください。');
      }
      const user = await userRes.json();
      if (!user.id) {
        return res.status(400).send('認証に失敗しました。もう一度お試しください。');
      }

      // セッション固定対策: ログイン成立時にセッションIDを振り直す
      req.session.regenerate((err) => {
        if (err) {
          console.error('[oauth] session regenerate failed:', err);
          return res.status(500).send('認証中にエラーが発生しました。');
        }
        req.session.discordUser = { id: user.id, username: user.username };
        res.redirect('/quiz');
      });
    } catch (e) {
      console.error('[oauth] error:', e);
      res.status(500).send('認証中にエラーが発生しました。');
    }
  });

  // ---- クイズ表示 ----
  app.get('/quiz', requireLogin, async (req, res) => {
    const discordId = req.session.discordUser.id;

    // 1. まずDiscordのロール状態を直接チェックする
    const [verified, unverified] = await Promise.all([
      hasVerifiedRole(discordId).catch(() => false),
      hasUnverifiedRole(discordId).catch(() => false),
    ]);

    if (verified) {
      return res.render('success', { alreadyVerified: true });
    }

    if (unverified) {
      return res.render('blocked', {
        reason: '非認証ロールが付与されています。再挑戦するには一度サーバーから退出し、再度参加してください。',
      });
    }

    // 2. ロールを持っていない場合、DBレコードを確認する
    let member = db.getMember(discordId);

    // DBにいない（ロールを外されて再認証になった人や、DBがリセットされた人）場合は今参加した扱いとしてDB登録！
    if (!member) {
      const guildId = GUILD_ID || '';
      db.upsertJoin(discordId, guildId, req.session.discordUser.username);
      member = db.getMember(discordId);
    }

    // 3. クールタイム中か確認
    const now = Date.now();
    if (member.cooldown_until && member.cooldown_until > now) {
      const remainingSec = Math.ceil((member.cooldown_until - now) / 1000);
      return res.render('wait', { remainingSec });
    }

    let questionIds = [];
    if (member.assigned_questions) {
      try {
        questionIds = JSON.parse(member.assigned_questions);
      } catch (e) {
        questionIds = [];
      }
    }

    if (!questionIds || questionIds.length === 0) {
      const selected = pickRandomQuestions(Number(QUIZ_QUESTION_COUNT) || 3);
      questionIds = selected.map((q) => q.id);
      db.setAssignedQuestions(discordId, questionIds); // ★ DBに永続化！
    }

    const questions = getQuestionsByIds(questionIds);

    res.render('quiz', {
      questions: questions.map((q) => ({ id: q.id, question: q.question, choices: q.choices })),
      csrfToken: csrfToken(req),
    });
  });

  // ---- クイズ採点 ----
  app.post('/quiz/submit', requireLogin, verifyCsrf, async (req, res) => {
    const discordId = req.session.discordUser.id;
    const member = db.getMember(discordId);
    if (!member) return res.redirect('/quiz');

    let questionIds = [];
    if (member.assigned_questions) {
      try { questionIds = JSON.parse(member.assigned_questions); } catch (e) {}
    }
    if (questionIds.length === 0) return res.redirect('/quiz');

    const questions = getQuestionsByIds(questionIds);
    const allCorrect = questions.every((q) => {
      const submitted = req.body[q.id];
      return submitted !== undefined && Number(submitted) === q.answerIndex;
    });

    db.setAssignedQuestions(discordId, null);

    if (allCorrect) {
      req.session.quizPassed = true;
      return res.redirect('/captcha');
    }

    // 不正解: クールタイム付与 + 連続不正解カウント
    const cooldownMs = (Number(COOLDOWN_MINUTES) || 1) * 60 * 1000;
    db.setCooldown(discordId, Date.now() + cooldownMs);
    const streak = db.incrementWrongStreak(discordId);

    const maxStreak = Number(MAX_WRONG_STREAK) || 3;
    if (streak >= maxStreak) {
      try {
        await discordActions.grantUnverifiedRole(discordId);
        db.deleteMember(discordId);
      } catch (e) {
        console.error('[quiz] 非認証ロール付与に失敗:', e.message);
      }
      return res.render('blocked', {
        reason: `クイズに${maxStreak}回連続で不正解だったため、非認証ロールが付与されました。再挑戦するには一度サーバーから退出し、再度参加してください。`,
      });
    }

    res.render('fail', {
      cooldownMinutes: Number(COOLDOWN_MINUTES) || 1,
      streak,
      maxStreak,
    });
  });

  // ---- Turnstile表示 ----
  app.get('/captcha', requireLogin, (req, res) => {
    if (!req.session.quizPassed) return res.redirect('/quiz');
    res.render('captcha', { siteKey: TURNSTILE_SITE_KEY, csrfToken: csrfToken(req) });
  });

  // ---- Turnstile検証 → ロール付与 ----
  app.post('/captcha/verify', requireLogin, verifyCsrf, async (req, res) => {
    if (!req.session.quizPassed) return res.redirect('/quiz');

    // 1. Cloudflare Turnstile から渡されるトークンを取得
    const token = req.body['cf-turnstile-response'];
    if (!token) {
      return res.render('captcha', {
        siteKey: TURNSTILE_SITE_KEY,
        csrfToken: csrfToken(req),
        error: '認証チェックを完了してください。',
      });
    }

    try {
      // 2. Cloudflare の siteverify エンドポイントへ検証リクエスト
      const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          secret: TURNSTILE_SECRET_KEY,
          response: token,
          remoteip: req.ip,
        }),
      });
      const verifyData = await verifyRes.json();

      // 3. 検証失敗時の処理
      if (!verifyData.success) {
        return res.render('captcha', {
          siteKey: TURNSTILE_SITE_KEY,
          csrfToken: csrfToken(req),
          error: 'Turnstileの検証に失敗しました。もう一度お試しください。',
        });
      }

      // 4. 検証成功：Discordロール付与とDB更新
      const discordId = req.session.discordUser.id;
      await grantVerifiedRole(discordId);
      db.deleteMember(discordId);
      req.session.quizPassed = false;

      res.render('success', { alreadyVerified: false });
    } catch (e) {
      console.error('[captcha] error:', e);
      res.status(500).send('検証中にエラーが発生しました。しばらくしてから再度お試しください。');
    }
  });

  return app;
}

module.exports = createServer;
