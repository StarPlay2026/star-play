} catch (error) {
      console.error("History error:", error);
      res.status(500).json({
        error: "خطا در تاریخچه بازی."
      });
    }
  }
);

// =====================================
// ADMIN
// =====================================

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
      res.status(500).json({ error: "خطای پنل مدیریت." });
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
        SELECT telegram_id, username, first_name,
                balance, created_at
         FROM users ORDER BY created_at DESC LIMIT 100
      );

      res.json({
        success: true,
        users: result.rows
      });

    } catch (error) {
      console.error(error);
      res.status(500).json({ error: "خطا در کاربران." });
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
        SELECT * FROM transactions
         ORDER BY created_at DESC LIMIT 100
      );

      res.json({
        success: true,
        transactions: result.rows
      });

    } catch (error) {
      console.error(error);
      res.status(500).json({ error: "خطا در تراکنش‌ها." });
    }
  }
);

// =====================================
// HEALTH
// =====================================

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "STARX is running"
  });
});

// =====================================
// TELEGRAM BOT
// =====================================

function setupBot() {
  if (!BOT_TOKEN) {
    console.log("BOT_TOKEN is missing.");
    return;
  }

  bot = new TelegramBot(BOT_TOKEN, {
    polling: true
  });

  bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;

    try {
      if (WEBAPP_URL) {
        await bot.sendMessage(
          chatId,
          "به STARX خوش آمدی 🔥",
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
      } else {
        await bot.sendMessage(
          chatId,
          "آدرس مینی‌اپ تنظیم نشده است."
        );
      }
    } catch (error) {
      console.error("Bot error:", error);
    }
  });

  bot.on("polling_error", (error) => {
    console.error("Bot polling error:", error.message);
  });

  console.log("Telegram bot started.");
}

// =====================================
// START SERVER
// =====================================

async function startServer() {
  try {
    await setupDatabase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(STARX server started on port ${PORT});
    });

    setupBot();

  } catch (error) {
    console.error("Server startup error:", error);
    process.exit(1);
  }
}

startServer();
