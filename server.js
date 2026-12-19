const express = require("express");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
app.use(express.json());
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const WEBAPP_URL = process.env.WEBAPP_URL || "https://star-play.onrender.com";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL تنظیم نشده است!");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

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
}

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
    Math.floor((now.getTime() - midnight.getTime()) / 43200) + 1
  );

  const saved = await pool.query(
    "SELECT COALESCE(MAX(day_number),0)::int AS last FROM rounds WHERE day_key=$1",
    [day]
  );

  const last = saved.rows[0].last;
  const { results, random } = getDailyResults(day);

  for (let n = 1; n <= last; n++) {
    // هماهنگ‌سازی ترتیب تولید اعداد تصادفی
    random();
  }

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

app.get("/api/stats", async (req, res) => {
  try {
    const day = new Date().toISOString().slice(0, 10);

    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE result_group='HIGH')::int AS high,
        COUNT(*) FILTER (WHERE result_group='LOW')::int AS low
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
    res.status(500).json({ error: "Database error" });
  }
});

app.get("/api/rounds", async (req, res) => {
  try {
    const limit = Math.min(
      100,
      Math.max(1, Number(req.query.limit) || 30)
    );

    const offset = Math.max(0, Number(req.query.offset) || 0);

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
    res.status(500).json({ error: "History error" });
  }
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

async function start() {
  await setupDatabase();
  await generateRounds();

  setInterval(() => {
    generateRounds().catch(console.error);
  }, 1000);

  app.listen(PORT, () => {
    console.log("STAR PLAY server started");
  });

  if (process.env.BOT_TOKEN) {
    const bot = new TelegramBot(
      process.env.BOT_TOKEN,
      { polling: true }
    );

    bot.onText(/\/start/, (msg) => {
      bot.sendMessage(
        msg.chat.id,
        "به STAR PLAY خوش آمدی ⭐",
        {
          reply_markup: {
            inline_keyboard: [[
              {
                text: "ورود به STAR PLAY",
                web_app: { url: WEBAPP_URL }
              }
            ]]
          }
        }
      );
    });
  }
}

start().catch(error => {
  console.error("Startup error:", error);
  process.exit(1);
});
