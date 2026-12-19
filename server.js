
require("dotenv").config();

const express = require("express");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");

const app = express();

app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL =
  process.env.WEBAPP_URL || "https://star-play.onrender.com";

const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL تنظیم نشده است!");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// ---------- DATABASE ----------

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rounds (
      id BIGSERIAL PRIMARY KEY,
      day_key DATE NOT NULL,
      day_number INTEGER NOT NULL,
      multiplier NUMERIC(10,2) NOT NULL,
      result_group TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE(day_key, day_number)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      telegram_id BIGINT PRIMARY KEY,
      username TEXT,
      balance BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS promo_claims (
      id BIGSERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL REFERENCES users(telegram_id),
      code TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(telegram_id, code)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      telegram_id BIGINT NOT NULL REFERENCES users(telegram_id),
      type TEXT NOT NULL,
      amount BIGINT NOT NULL,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log("Database tables ready.");
}

// ---------- TELEGRAM SECURITY ----------

function verifyTelegramData(initData) {
  if (!BOT_TOKEN || !initData) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;

  const authDate = Number(params.get("auth_date"));

  if (
    !authDate ||
    authDate > Date.now() / 1000 + 60 ||
    Date.now() / 1000 - authDate > 86400
  ) {
    return null;
  }

  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  try {
    const a = Buffer.from(calculatedHash, "hex");
    const b = Buffer.from(hash, "hex");

    if (
      a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)
    ) {
      return null;
    }

    const user = JSON.parse(params.get("user") || "{}");

    if (!user.id) return null;

    return user;
  } catch {
    return null;
  }
}

// ---------- USER AUTH ----------

async function telegramAuth(req, res, next) {
  try {
    const initData = req.get("x-telegram-init-data");
    const user = verifyTelegramData(initData);

    if (!user) {
      return res.status(401).json({
        error: "لطفاً از طریق تلگرام وارد شوید."
      });
    }

    await pool.query(
      `INSERT INTO users (telegram_id, username)
       VALUES ($1, $2)
       ON CONFLICT (telegram_id)
       DO UPDATE SET username = EXCLUDED.username`,
      [String(user.id), user.username || null]
    );

    req.telegramUser = user;

    next();
  } catch (error) {
    console.error("Telegram auth error:", error);

    res.status(500).json({
      error: "خطای احراز هویت"
    });
  }
}

// ---------- ADMIN AUTH ----------

function adminAuth(req, res, next) {
  if (!ADMIN_TELEGRAM_ID) {
    return res.status(503).json({
      error: "شناسه مدیر در سرور تنظیم نشده است."
    });
  }

  if (
    String(req.telegramUser.id) !==
    String(ADMIN_TELEGRAM_ID)
  ) {
    return res.status(403).json({
      error: "شما دسترسی مدیریت ندارید."
    });
  }

  next();
}

// ---------- DAILY RESULTS ----------

function getDailyResults(day) {
  let seed = 123456789;

  for (const char of day) {
    seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  }

  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const results = [
    ...Array(1000).fill("HIGH"),
    ...Array(1000).fill("LOW")
  ];

  for (let i = results.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [results[i], results[j]] = [results[j], results[i]];
  }

  return { results, random };
}

async function generateRounds() {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z");

  const due = Math.min(
    2000,
    Math.floor(
      (now.getTime() - midnight.getTime()) / 43200
    ) + 1
  );

  const saved = await pool.query(
    `SELECT COALESCE(MAX(day_number),0)::int AS last
     FROM rounds WHERE day_key=$1`,
    [day]
  );

  const last = saved.rows[0].last;
  const { results, random } = getDailyResults(day);

  for (let n = 1; n <= last; n++) random();

  for (let n = last + 1; n <= due; n++) {
    const group = results[n - 1];

    const multiplier = group === "HIGH"
      ? 1.81 + random() * 8.19
      : 1.01 + random() * 0.78;

    const createdAt = new Date(
      midnight.getTime() + (n - 1) * 43200
    );

    await pool.query(
      `INSERT INTO rounds
       (day_key, day_number, multiplier, result_group, created_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (day_key, day_number) DO NOTHING`,
      [
        day,
        n,
        multiplier.toFixed(2),
        group,
        createdAt
      ]
    );
  }
}

// ---------- PUBLIC STATS ----------

app.get("/api/stats", async (req, res) => {
  try {
    const day = new Date().toISOString().slice(0, 10);

    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE result_group='HIGH'
        )::int AS high,
        COUNT(*) FILTER (
          WHERE result_group='LOW'
        )::int AS low
      FROM rounds
      WHERE day_key=$1
    `, [day]);

    res.json({
      day,
      ...result.rows[0],
      dailyTarget: 2000
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Database error"
    });
  }
});

// ---------- ROUNDS HISTORY ----------

app.get("/api/rounds", async (req, res) => {
  try {
    const limit = Math.min(
      100,
      Math.max(1, Number(req.query.limit) || 30)
    );

    const offset = Math.max(
      0,
      Number(req.query.offset) || 0
    );

    const result = await pool.query(`
      SELECT *
      FROM rounds
      ORDER BY created_at DESC, id DESC
      LIMIT $1 OFFSET $2
    `, [limit, offset]);

    const count = await pool.query(
      "SELECT COUNT(*)::int AS total FROM rounds"
    );

    res.json({
      rounds: result.rows,
      total: count.rows[0].total
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "History error"
    });
  }
});

// ---------- USER BALANCE ----------

app.get("/api/me", telegramAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT telegram_id, username, balance
       FROM users WHERE telegram_id=$1`,
      [String(req.telegramUser.id)]
    );

    res.json({
      user: result.rows[0]
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "خطای دریافت موجودی"
    });
  }
});

// ---------- PROMO CODE ----------

app.post("/api/redeem", telegramAuth, async (req, res) => {
  const code = String(
    req.body.code || ""
  ).trim().toUpperCase();

  if (code !== "FILOO") {
    return res.status(400).json({
      error: "کد واردشده معتبر نیست."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      "SELECT pg_advisory_xact_lock(717388304)"
    );

    const alreadyUsed = await client.query(
      `SELECT id FROM promo_claims
       WHERE telegram_id=$1 AND code=$2`,
      [String(req.telegramUser.id), "FILOO"]
    );

    if (alreadyUsed.rowCount > 0) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        error: "شما قبلاً از این کد استفاده کرده‌اید."
      });
    }

    const count = await client.query(
      `SELECT COUNT(*)::int AS total
       FROM promo_claims WHERE code=$1`,
      ["FILOO"]
    );

    if (count.rows[0].total >= 1000) {
      await client.query("ROLLBACK");

      return res.status(410).json({
        error: "ظرفیت ۱۰۰۰ نفری کد تمام شده است."
      });
    }

    await client.query(
      `INSERT INTO promo_claims
       (telegram_id, code)
       VALUES ($1,$2)`,
      [String(req.telegramUser.id), "FILOO"]
    );

    const updated = await client.query(
      `UPDATE users
       SET balance = balance + 5000
       WHERE telegram_id=$1
       RETURNING balance`,
      [String(req.telegramUser.id)]
    );

    await client.query(
      `INSERT INTO transactions
       (telegram_id, type, amount, description)
       VALUES ($1,$2,$3,$4)`,
      [
        String(req.telegramUser.id),
        "PROMO",
        5000,
        "کد هدیه FILOO - امتیاز آزمایشی"
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "۵۰۰۰ امتیاز آزمایشی اضافه شد.",
      balance: updated.rows[0].balance
    });

  } catch (error) {
    await client.query("ROLLBACK");

    console.error(error);

    res.status(500).json({
      error: "خطای شارژ حساب"
    });
  } finally {
    client.release();
  }
});

// ---------- ADMIN SUMMARY ----------

app.get(
  "/api/admin/summary",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const users = await pool.query(`
        SELECT
          COUNT(*)::int AS total_users,
          COALESCE(SUM(balance),0)::text AS total_balance
        FROM users
      `);

      const transactions = await pool.query(`
        SELECT COUNT(*)::int AS total_transactions
        FROM transactions
      `);

      res.json({
        users: users.rows[0].total_users,
        balance: users.rows[0].total_balance,
        transactions:
          transactions.rows[0].total_transactions
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error: "خطای دریافت آمار"
      });
    }
  }
);

// ---------- ADMIN USERS ----------

app.get(
  "/api/admin/users",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          telegram_id,
          username,
          balance,
          created_at
        FROM users
        ORDER BY created_at DESC
        LIMIT 100
      `);

      res.json({
        users: result.rows
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error: "خطای دریافت کاربران"
      });
    }
  }
);

// ---------- ADMIN TRANSACTIONS ----------

app.get(
  "/api/admin/transactions",
  telegramAuth,
  adminAuth,
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          id,
          telegram_id,
          type,
          amount,
          description,
          created_at
        FROM transactions
        ORDER BY created_at DESC
        LIMIT 100
      `);

      res.json({
        transactions: result.rows
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error: "خطای دریافت تراکنش‌ها"
      });
    }
  }
);

// ---------- HEALTH ----------

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "STARX"
  });
});

// ---------- START SERVER AND BOT ----------

async function start() {
  await setupDatabase();

  await generateRounds();

  setInterval(() => {
    generateRounds().catch(console.error);
  }, 1000);

  app.listen(PORT, () => {
    console.log("STARX server started on port " + PORT);
  });

  if (BOT_TOKEN) {
    const bot = new TelegramBot(
      BOT_TOKEN,
      { polling: true }
    );

    bot.onText(/\/start/, (msg) => {
      bot.sendMessage(
        msg.chat.id,
        "به STARX خوش آمدی ⭐",
        {
          reply_markup: {
            inline_keyboard: [[
              {
                text: "🚀 ورود به STARX",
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
  } else {
    console.warn("BOT_TOKEN تنظیم نشده است.");
  }
}

start().catch(error => {
  console.error("Startup error:", error);
  process.exit(1);
});
