
require("dotenv").config();

const express = require("express");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || "");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL تنظیم نشده است.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

const bot = BOT_TOKEN
  ? new TelegramBot(BOT_TOKEN, { polling: true })
  : null;

const MIN_BET = 1;
const MAX_BET = 1000000000;
const MAX_MINES = 24;
const CRASH_SPEED = 0.10;
const HOUSE_EDGE = 0.97;

function verifyTelegram(initData) {
  if (!BOT_TOKEN || !initData) return null;

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;

    params.delete("hash");

    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");

    const secret = crypto
      .createHmac("sha256", "WebAppData")
      .update(BOT_TOKEN)
      .digest();

    const calculated = crypto
      .createHmac("sha256", secret)
      .update(dataCheckString)
      .digest("hex");

    const received = Buffer.from(hash, "hex");
    const expected = Buffer.from(calculated, "hex");

    if (
      received.length !== expected.length ||
      !crypto.timingSafeEqual(received, expected)
    ) return null;

    const authDate = Number(params.get("auth_date"));

    if (!authDate || Date.now() / 1000 - authDate > 86400) {
      return null;
    }

    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

async function telegramAuth(req, res, next) {
  const user = verifyTelegram(req.headers["x-telegram-init-data"]);

  if (!user || !user.id) {
    return res.status(401).json({
      error: "احراز هویت تلگرام نامعتبر است."
    });
  }

  req.telegramUser = user;

  try {
    await pool.query(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (telegram_id)
       DO UPDATE SET username=$2, first_name=$3`,
      [
        String(user.id),
        user.username || "",
        user.first_name || ""
      ]
    );

    next();
  } catch (error) {
    console.error("Telegram auth error:", error);
    res.status(500).json({ error: "خطای دیتابیس." });
  }
}

function adminAuth(req, res, next) {
  if (!ADMIN_ID || String(req.telegramUser.id) !== ADMIN_ID) {
    return res.status(403).json({ error: "دسترسی غیرمجاز." });
  }

  next();
}

function validBet(value) {
  const amount = Number(value);

  return Number.isSafeInteger(amount) &&
    amount >= MIN_BET &&
    amount <= MAX_BET;
}

function randomInteger(max) {
  return crypto.randomInt(0, max);
}

function createMinePositions(count) {
  const positions = new Set();

  while (positions.size < count) {
    positions.add(randomInteger(25));
  }

  return [...positions];
}

function getCrashMultiplier(startedAt) {
  const seconds = Math.max(
    0,
    (Date.now() - new Date(startedAt).getTime()) / 1000
  );

  return Number((1 + seconds * CRASH_SPEED).toFixed(2));
}

function getMinesMultiplier(safeCount, mineCount) {
  if (safeCount <= 0) return 1;

  let multiplier = HOUSE_EDGE;

  for (let i = 0; i < safeCount; i++) {
    multiplier *= (25 - i) / (25 - mineCount - i);
  }

  return Number(multiplier.toFixed(4));
}

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      telegram_id TEXT PRIMARY KEY,
      username TEXT DEFAULT '',
      first_name TEXT DEFAULT '',
      balance BIGINT DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS game_sessions (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL,
      game TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      score BIGINT DEFAULT 0,
      crash_point NUMERIC,
      started_at TIMESTAMP DEFAULT NOW(),
      finished_at TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS rounds (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL,
      amount BIGINT DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS promo_claims (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL,
      code TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(telegram_id, code)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL,
      type TEXT NOT NULL,
      amount BIGINT DEFAULT 0,
      status TEXT DEFAULT 'completed',
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // اصلاح ساختار دیتابیس قدیمی بدون حذف اطلاعات
  await pool.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS username TEXT DEFAULT '';

    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS first_name TEXT DEFAULT '';

    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS balance BIGINT DEFAULT 0;

    ALTER TABLE game_sessions
    ADD COLUMN IF NOT EXISTS stake BIGINT DEFAULT 0;

    ALTER TABLE game_sessions
    ADD COLUMN IF NOT EXISTS mines_count INTEGER DEFAULT 0;

    ALTER TABLE game_sessions
    ADD COLUMN IF NOT EXISTS mines JSONB DEFAULT '[]'::jsonb;

    ALTER TABLE game_sessions
    ADD COLUMN IF NOT EXISTS revealed JSONB DEFAULT '[]'::jsonb;

    ALTER TABLE game_sessions
    ADD COLUMN IF NOT EXISTS multiplier NUMERIC DEFAULT 1;
  `);

  console.log("Database tables ready.");
}

// دریافت موجودی
app.get("/api/me", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT telegram_id, username, first_name, balance
       FROM users WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    res.json({
      success: true,
      user: result.rows[0]
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در دریافت اطلاعات." });
  }
});

// کد هدیه آزمایشی
app.post("/api/redeem", telegramAuth, async (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();

  if (code !== "FILOO") {
    return res.status(400).json({ error: "کد معتبر نیست." });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO promo_claims (telegram_id, code)
       VALUES ($1, $2)`,
      [String(req.telegramUser.id), code]
    );

    const updated = await client.query(
      `UPDATE users
       SET balance=balance+5000
       WHERE telegram_id=$1
       RETURNING balance`,
      [String(req.telegramUser.id)]
    );

    await client.query(
      `INSERT INTO transactions (telegram_id, type, amount)
       VALUES ($1, 'promo', 5000)`,
      [String(req.telegramUser.id)]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "۵۰۰۰ امتیاز آزمایشی اضافه شد.",
      balance: updated.rows[0].balance
    });
  } catch (error) {
    await client.query("ROLLBACK");

    if (error.code === "23505") {
      return res.status(400).json({
        error: "این کد قبلاً استفاده شده است."
      });
    }

    console.error(error);
    res.status(500).json({ error: "خطا در ثبت کد." });
  } finally {
    client.release();
  }
});

// آمار بازی‌ها
app.get("/api/stats", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT COUNT(*) AS games,
       COALESCE(SUM(score),0) AS score
       FROM game_sessions WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    res.json({ success: true, stats: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در آمار." });
  }
});

// تاریخچه دورها
app.get("/api/rounds", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM rounds
       WHERE telegram_id=$1
       ORDER BY created_at DESC LIMIT 30`,
      [String(req.telegramUser.id)]
    );

    res.json({ success: true, rounds: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در تاریخچه." });
  }
});

// شروع بازی با مبلغ دلخواه
app.post("/api/games/start", telegramAuth, async (req, res) => {
  const game = String(req.body.game || "").toLowerCase();
  const amount = Number(req.body.amount);
  const mineCount = Number(req.body.minesCount || 3);

  if (!["crash", "mines"].includes(game)) {
    return res.status(400).json({ error: "بازی نامعتبر است." });
  }

  if (!validBet(amount)) {
    return res.status(400).json({
      error: "مبلغ بازی باید یک عدد صحیح مثبت باشد."
    });
  }

  if (
    game === "mines" &&
    (!Number.isInteger(mineCount) || mineCount < 1 || mineCount > MAX_MINES)
  ) {
    return res.status(400).json({
      error: "تعداد بمب باید بین ۱ تا ۲۴ باشد."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const userResult = await client.query(
      `SELECT balance FROM users
       WHERE telegram_id=$1 FOR UPDATE`,
      [String(req.telegramUser.id)]
    );

    if (!userResult.rows.length) {
      throw new Error("کاربر پیدا نشد.");
    }

    const balance = Number(userResult.rows[0].balance);

    if (balance < amount) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "موجودی امتیاز شما کافی نیست."
      });
    }

    await client.query(
      `UPDATE users SET balance=balance-$1
       WHERE telegram_id=$2`,
      [amount, String(req.telegramUser.id)]
    );

    const crashPoint = game === "crash"
      ? Number((1.2 + Math.random() * 4.8).toFixed(2))
      : null;

    const mines = game === "mines"
      ? createMinePositions(mineCount)
      : [];

    const result = await client.query(
      `INSERT INTO game_sessions
       (telegram_id, game, status, score, crash_point,
        stake, mines_count, mines, revealed, multiplier)
       VALUES ($1, $2, 'active', 0, $3, $4, $5, $6, '[]'::jsonb, 1)
       RETURNING id, game, started_at, stake, mines_count`,
      [
        String(req.telegramUser.id),
        game,
        crashPoint,
        amount,
        game === "mines" ? mineCount : 0,
        JSON.stringify(mines)
      ]
    );

    await client.query(
      `INSERT INTO transactions (telegram_id, type, amount)
       VALUES ($1, 'game_bet', $2)`,
      [String(req.telegramUser.id), amount]
    );

    const updatedBalance = await client.query(
      `SELECT balance FROM users WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      session: result.rows[0],
      balance: updatedBalance.rows[0].balance
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Game start error:", error);
    res.status(500).json({
      error: error.message || "شروع بازی ناموفق بود."
    });
  } finally {
    client.release();
  }
});

// پایان Crash و برداشت جایزه
app.post("/api/games/crash/stop", telegramAuth, async (req, res) => {
  const id = Number(req.body.sessionId);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: "شناسه بازی نامعتبر است." });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT * FROM game_sessions
       WHERE id=$1 AND telegram_id=$2
       AND game='crash' AND status='active'
       FOR UPDATE`,
      [id, String(req.telegramUser.id)]
    );

    if (!result.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        error: "بازی فعال پیدا نشد یا قبلاً تمام شده است."
      });
    }

    const session = result.rows[0];
    const multiplier = getCrashMultiplier(session.started_at);
    const crashed = multiplier >= Number(session.crash_point);

    let prize = 0;

    if (!crashed) {
      prize = Math.floor(Number(session.stake) * multiplier);

      await client.query(
        `UPDATE users SET balance=balance+$1
         WHERE telegram_id=$2`,
        [prize, String(req.telegramUser.id)]
      );

      await client.query(
        `INSERT INTO transactions (telegram_id, type, amount)
         VALUES ($1, 'game_win', $2)`,
        [String(req.telegramUser.id), prize]
      );
    }

    await client.query(
      `UPDATE game_sessions
       SET status=$1, score=$2, multiplier=$3, finished_at=NOW()
       WHERE id=$4`,
      [crashed ? "lost" : "won", prize, multiplier, id]
    );

    await client.query(
      `INSERT INTO rounds (telegram_id, amount)
       VALUES ($1, $2)`,
      [String(req.telegramUser.id), prize]
    );

    const balanceResult = await client.query(
      `SELECT balance FROM users WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      crashed,
      multiplier,
      score: prize,
      prize,
      balance: balanceResult.rows[0].balance,
      message: crashed
        ? "ضریب قبل از برداشت متوقف شد. این دست باخت بود."
        : "جایزه با موفقیت به موجودی اضافه شد."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "خطا در پایان بازی." });
  } finally {
    client.release();
  }
});

// انتخاب خانه در Mines
app.post("/api/games/mines/reveal", telegramAuth, async (req, res) => {
  const id = Number(req.body.sessionId);
  const cell = Number(req.body.cell);

  if (
    !Number.isInteger(id) ||
    !Number.isInteger(cell) ||
    cell < 0 ||
    cell > 24
  ) {
    return res.status(400).json({ error: "اطلاعات خانه نامعتبر است." });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT * FROM game_sessions
       WHERE id=$1 AND telegram_id=$2
       AND game='mines' AND status='active'
       FOR UPDATE`,
      [id, String(req.telegramUser.id)]
    );

    if (!result.rows.length) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        error: "بازی فعال پیدا نشد."
      });
    }

    const session = result.rows[0];
    const mines = session.mines || [];
    const revealed = session.revealed || [];

    if (revealed.includes(cell)) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "این خانه قبلاً انتخاب شده است."
      });
    }

    if (mines.includes(cell)) {
      await client.query(
        `UPDATE game_sessions
         SET status='lost', score=0, finished_at=NOW()
         WHERE id=$1`,
        [id]
      );

      const balanceResult = await client.query(
        `SELECT balance FROM users WHERE telegram_id=$1`,
        [String(req.telegramUser.id)]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        result: "mine",
        finished: true,
        cell,
        prize: 0,
        balance: balanceResult.rows[0].balance,
        message: "💣 بمب پیدا شد! این دست باخت بود."
      });
    }

    revealed.push(cell);

    const multiplier = getMinesMultiplier(
      revealed.length,
      Number(session.mines_count)
    );

    await client.query(
      `UPDATE game_sessions
       SET revealed=$1::jsonb, multiplier=$2
       WHERE id=$3`,
      [JSON.stringify(revealed), multiplier, id]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      result: "safe",
      finished: false,
      cell,
      safeCount: revealed.length,
      multiplier,
      possiblePrize: Math.floor(Number(session.stake) * multiplier),
      message: "💎 خانه امن بود! می‌توانی ادامه بدهی یا جایزه را برداشت کنی."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "خطا در بازی." });
  } finally {
    client.release();
  }
});

// برداشت جایزه Mines
app.post("/api/games/mines/cashout", telegramAuth, async (req, res) => {
  const id = Number(req.body.sessionId);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: "شناسه بازی نامعتبر است." });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT * FROM game_sessions
       WHERE id=$1 AND telegram_id=$2
       AND game='mines' AND status='active'
       FOR UPDATE`,
      [id, String(req.telegramUser.id)]
    );

    if (!result.rows.length) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        error: "بازی فعال پیدا نشد."
      });
    }

    const session = result.rows[0];
    const revealed = session.revealed || [];

    if (revealed.length === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "برای برداشت جایزه ابتدا حداقل یک خانه امن انتخاب کن."
      });
    }

    const multiplier = getMinesMultiplier(
      revealed.length,
      Number(session.mines_count)
    );

    const prize = Math.floor(Number(session.stake) * multiplier);

    await client.query(
      `UPDATE users SET balance=balance+$1
       WHERE telegram_id=$2`,
      [prize, String(req.telegramUser.id)]
    );

    await client.query(
      `UPDATE game_sessions
       SET status='won', score=$1, multiplier=$2, finished_at=NOW()
       WHERE id=$3`,
      [prize, multiplier, id]
    );

    await client.query(
      `INSERT INTO transactions (telegram_id, type, amount)
       VALUES ($1, 'game_win', $2)`,
      [String(req.telegramUser.id), prize]
    );

    await client.query(
      `INSERT INTO rounds (telegram_id, amount)
       VALUES ($1, $2)`,
      [String(req.telegramUser.id), prize]
    );

    const balanceResult = await client.query(
      `SELECT balance FROM users WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      prize,
      multiplier,
      balance: balanceResult.rows[0].balance,
      message: "جایزه با موفقیت به موجودی اضافه شد."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "خطا در برداشت جایزه." });
  } finally {
    client.release();
  }
});

// تاریخچه بازی‌ها
app.get("/api/games/history", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, game, status, score, stake, multiplier,
       started_at, finished_at
       FROM game_sessions
       WHERE telegram_id=$1
       ORDER BY started_at DESC LIMIT 30`,
      [String(req.telegramUser.id)]
    );

    res.json({
      success: true,
      sessions: result.rows
    });
  } catch (error) {
    console.error("History error:", error);
    res.status(500).json({
      error: "خطا در تاریخچه بازی."
    });
  }
});

// پنل مدیریت
app.get(
  "/api/admin/summary",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const users = await pool.query(
        "SELECT COUNT(*) FROM users"
      );

      const games = await pool.query(
        "SELECT COUNT(*) FROM game_sessions"
      );

      const points = await pool.query(
        "SELECT COALESCE(SUM(balance),0) AS total FROM users"
      );

      res.json({
        success: true,
        users: Number(users.rows[0].count),
        games: Number(games.rows[0].count),
        totalPoints: Number(points.rows[0].total)
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: "خطای پنل مدیریت."
      });
    }
  }
);

app.get(
  "/api/admin/users",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT telegram_id, username, first_name,
         balance, created_at
         FROM users ORDER BY created_at DESC LIMIT 100`
      );

      res.json({
        success: true,
        users: result.rows
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: "خطا در دریافت کاربران."
      });
    }
  }
);

app.get(
  "/api/admin/transactions",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT * FROM transactions
         ORDER BY created_at DESC LIMIT 100`
      );

      res.json({
        success: true,
        transactions: result.rows
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        error: "خطا در تراکنش‌ها."
      });
    }
  }
);

// ربات تلگرام
if (bot) {
  bot.onText(/\/start/, (msg) => {
    if (!WEBAPP_URL) {
      return bot.sendMessage(
        msg.chat.id,
        "آدرس برنامه تنظیم نشده است."
      );
    }

    bot.sendMessage(
      msg.chat.id,
      "به STARX خوش آمدی!",
      {
        reply_markup: {
          inline_keyboard: [[
            {
              text: "ورود به STARX",
              web_app: { url: WEBAPP_URL }
            }
          ]]
        }
      }
    );
  });

  bot.on("polling_error", (error) => {
    console.error(
      "Telegram polling error:",
      error.message
    );
  });
}

app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "STARX"
  });
});

async function startServer() {
  try {
    await setupDatabase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(
        `STARX server started on port ${PORT}`
      );
    });
  } catch (error) {
    console.error("Server startup error:", error);
    process.exit(1);
  }
}

startServer();
