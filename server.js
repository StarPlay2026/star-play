require("dotenv").config();
const express = require("express");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
app.use(express.static("public"));
const port = process.env.PORT || 3000;

if (process.env.BOT_TOKEN && process.env.WEBAPP_URL) {
  const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
  bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    bot.sendMessage(chatId,
      "به STAR PLAY خوش آمدی ⭐\\nبرای باز کردن نسخه آزمایشی روی دکمه زیر بزن.",
      { reply_markup: { inline_keyboard: [[
        { text: "🚀 باز کردن STAR PLAY", web_app: { url: process.env.WEBAPP_URL } }
      ]] } }
    );
  });
  bot.on("polling_error", (err) => console.error("Telegram polling error:", err.message));
} else {
  console.warn("BOT_TOKEN یا WEBAPP_URL تنظیم نشده؛ فقط وب‌اپ اجرا می‌شود.");
}

app.listen(port, () => console.log(`STAR PLAY running on port ${port}`));