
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

    if (!crypto.timingSafeEqual(
      Buffer.from(hash, "hex"),
      Buffer.from(calculated, "hex")
    )) return null;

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
  const initData = req.headers["x-telegram-init-data"];
  const user = verifyTelegram(initData);

  if (!user || !user.id) {
    return res.status(401).json({ error: "احراز هویت تلگرام نامعتبر است." });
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
    console.error(error);
    res.status(500).json({ error: "خطای دیتابیس." });
  }
}

function adminAuth(req, res, next) {
  if (String(req.telegramUser.id) !== ADMIN_ID || !ADMIN_ID) {
    return res.status(403).json({ error: "دسترسی غیرمجاز." });
  }
  next();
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

  // اصلاح جدول قدیمی users بدون حذف اطلاعات قبلی
  await pool.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS first_name TEXT DEFAULT ''
  `);

  console.log("Database tables ready.");
}

app.get("/health", (req, res) => {
  res.json({ success: true, service: "STARX" });
});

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

    await client.query(
      `UPDATE users SET balance=balance+5000
       WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    await client.query(
      `INSERT INTO transactions (telegram_id, type, amount)
       VALUES ($1, 'promo', 5000)`,
      [String(req.telegramUser.id)]
    );

    await client.query("COMMIT");
    res.json({ success: true, message: "۵۰۰۰ امتیاز آزمایشی اضافه شد." });
  } catch (error) {
    await client.query("ROLLBACK");

    if (error.code === "23505") {
      return res.status(400).json({ error: "این کد قبلاً استفاده شده است." });
    }

    console.error(error);
    res.status(500).json({ error: "خطا در ثبت کد." });
  } finally {
    client.release();
  }
});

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

app.get("/api/rounds", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM rounds WHERE telegram_id=$1
       ORDER BY created_at DESC LIMIT 30`,
      [String(req.telegramUser.id)]
    );

    res.json({ success: true, rounds: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در تاریخچه." });
  }
});

app.post("/api/games/start", telegramAuth, async (req, res) => {
  const game = String(req.body.game || "").toLowerCase();

  if (!["crash", "mines"].includes(game)) {
    return res.status(400).json({ error: "بازی نامعتبر است." });
  }

  try {
    const crashPoint = game === "crash"
      ? Number((1 + Math.random() * 5).toFixed(2))
      : null;

    const result = await pool.query(
      `INSERT INTO game_sessions
       (telegram_id, game, crash_point)
       VALUES ($1, $2, $3)
       RETURNING id, game, started_at`,
      [String(req.telegramUser.id), game, crashPoint]
    );

    res.json({ success: true, session: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "شروع بازی ناموفق بود." });
  }
});

app.post("/api/games/crash/stop", telegramAuth, async (req, res) => {
  const id = Number(req.body.sessionId);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: "شناسه بازی نامعتبر است." });
  }

  try {
    const result = await pool.query(
      `SELECT * FROM game_sessions
       WHERE id=$1 AND telegram_id=$2
       AND game='crash' AND status='active'`,
      [id, String(req.telegramUser.id)]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "بازی پیدا نشد." });
    }

    const session = result.rows[0];
    const elapsed = (Date.now() - new Date(session.started_at).getTime()) / 1000;
    const multiplier = Number(Math.max(1, 1 + elapsed * 0.15).toFixed(2));
    const crashed = multiplier >= Number(session.crash_point);
    const score = crashed ? 0 : Math.round(multiplier * 100);

    await pool.query(
      `UPDATE game_sessions
       SET status=$1, score=$2, finished_at=NOW()
       WHERE id=$3`,
      [crashed ? "lost" : "won", score, id]
    );

    res.json({
      success: true,
      crashed,
      multiplier,
      score
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در پایان بازی." });
  }
});

app.post("/api/games/mines/reveal", telegramAuth, async (req, res) => {
  const id = Number(req.body.sessionId);
  const cell = Number(req.body.cell);

  if (
    !Number.isInteger(id) ||
    !Number.isInteger(cell) ||
    cell < 0 ||
    cell > 24
  ) {
    return res.status(400).json({ error: "اطلاعات نامعتبر است." });
  }

  try {
    const result = await pool.query(
      `SELECT * FROM game_sessions
       WHERE id=$1 AND telegram_id=$2
       AND game='mines' AND status='active'`,
      [id, String(req.telegramUser.id)]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "بازی فعال پیدا نشد." });
    }

    const score = Number(result.rows[0].score) + 100;

    await pool.query(
      `UPDATE game_sessions SET score=$1 WHERE id=$2`,
      [score, id]
    );

    res.json({ success: true, cell, score });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در بازی." });
  }
});

app.get("/api/games/history", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, game, status, score, started_at, finished_at
       FROM game_sessions
       WHERE telegram_id=$1
       ORDER BY started_at DESC LIMIT 30`,
      [String(req.telegramUser.id)]
    );

    res.json({ success: true, sessions: result.rows });
  } catch (error) {
    console.error("History error:", error);
    res.status(500).json({ error: "خطا در تاریخچه بازی." });
  }
});

app.get("/api/admin/summary", telegramAuth, adminAuth, async (req, res) => {
  try {
    const users = await pool.query("SELECT COUNT(*) FROM users");
    const games = await pool.query("SELECT COUNT(*) FROM game_sessions");

    res.json({
      success: true,
      users: Number(users.rows[0].count),
      games: Number(games.rows[0].count)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطای پنل مدیریت." });
  }
});

app.get("/api/admin/users", telegramAuth, adminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT telegram_id, username, first_name, balance, created_at
       FROM users ORDER BY created_at DESC LIMIT 100`
    );

    res.json({ success: true, users: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در دریافت کاربران." });
  }
});

app.get("/api/admin/transactions", telegramAuth, adminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM transactions
       ORDER BY created_at DESC LIMIT 100`
    );

    res.json({ success: true, transactions: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "خطا در تراکنش‌ها." });
  }
});

if (bot) {
  bot.onText(/\/start/, (msg) => {
    if (!WEBAPP_URL) {
      return bot.sendMessage(msg.chat.id, "آدرس برنامه تنظیم نشده است.");
    }

    bot.sendMessage(msg.chat.id, "به STARX خوش آمدی!", {
      reply_markup: {
        inline_keyboard: [[
          {
            text: "ورود به STARX",
            web_app: { url: WEBAPP_URL }
          }
        ]]
      }
    });
  });

  bot.on("polling_error", (error) => {
    console.error("Telegram polling error:", error.message);
  });
}

async function startServer() {
  try {
    await setupDatabase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`STARX server started on port ${PORT}`);
    });
  } catch (error) {
    console.error("Server startup error:", error);
    process.exit(1);
  }
}

startServer();
