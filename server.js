require('dotenv').config();
const express = require('express');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// --- Database setup (PostgreSQL yoki SQLite) ---
const USE_PG = !!process.env.DATABASE_URL;
let pool, sqliteDb;

if (USE_PG) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
} else {
  const Database = require('better-sqlite3');
  sqliteDb = new Database('quiz.db');
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS questions (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      type     TEXT NOT NULL,
      question TEXT NOT NULL,
      options  TEXT NOT NULL DEFAULT '[]',
      correct  TEXT NOT NULL DEFAULT '',
      answer   TEXT NOT NULL DEFAULT ''
    )
  `);
}

async function initDb() {
  if (!USE_PG) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS questions (
      id       SERIAL PRIMARY KEY,
      type     TEXT NOT NULL,
      question TEXT NOT NULL,
      options  JSONB NOT NULL DEFAULT '[]',
      correct  TEXT NOT NULL DEFAULT '',
      answer   TEXT NOT NULL DEFAULT ''
    )
  `);
}

// --- DB yordamchi funksiyalar ---
async function dbGetAll() {
  if (USE_PG) {
    const { rows } = await pool.query('SELECT * FROM questions ORDER BY id');
    return rows;
  }
  return sqliteDb.prepare('SELECT * FROM questions ORDER BY id').all()
    .map(r => ({ ...r, options: JSON.parse(r.options) }));
}

async function dbGetByIndex(index) {
  if (USE_PG) {
    const { rows } = await pool.query(
      'SELECT * FROM questions ORDER BY id LIMIT 1 OFFSET $1', [index]
    );
    return rows[0] || null;
  }
  const r = sqliteDb.prepare('SELECT * FROM questions ORDER BY id LIMIT 1 OFFSET ?').get(index);
  return r ? { ...r, options: JSON.parse(r.options) } : null;
}

async function dbCount() {
  if (USE_PG) {
    const { rows } = await pool.query('SELECT COUNT(*) AS n FROM questions');
    return parseInt(rows[0].n, 10);
  }
  return sqliteDb.prepare('SELECT COUNT(*) AS n FROM questions').get().n;
}

async function dbInsert(q) {
  if (USE_PG) {
    const { rows } = await pool.query(
      `INSERT INTO questions (type, question, options, correct, answer)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [q.type, q.question, q.options, q.correct, q.answer]
    );
    return rows[0];
  }
  const result = sqliteDb.prepare(
    'INSERT INTO questions (type, question, options, correct, answer) VALUES (?, ?, ?, ?, ?)'
  ).run(q.type, q.question, JSON.stringify(q.options), q.correct, q.answer);
  return { ...q, id: result.lastInsertRowid };
}

async function dbDelete(id) {
  if (USE_PG) {
    const { rowCount } = await pool.query('DELETE FROM questions WHERE id = $1', [id]);
    return rowCount > 0;
  }
  return sqliteDb.prepare('DELETE FROM questions WHERE id = ?').run(id).changes > 0;
}

// --- Config ---
const quizSessions = new Map();
const pendingActions = new Map();
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? Number(process.env.ADMIN_CHAT_ID) : null;
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

function isAdmin(msg) {
  return ADMIN_CHAT_ID !== null && msg.from && msg.from.id === ADMIN_CHAT_ID;
}

function requireAdmin(bot, msg) {
  if (!isAdmin(msg)) {
    bot.sendMessage(msg.chat.id, "Sizda bu amalni bajarish huquqi yo'q.");
    return false;
  }
  return true;
}

function isAdminSecret(req) {
  if (!ADMIN_SECRET) return true;
  const secret = String(req.headers['x-admin-secret'] || req.body.secret || '');
  return secret === ADMIN_SECRET;
}

function parseOptions(optionsRaw) {
  return (optionsRaw || '').toString().trim()
    .split(/[;,]+/)
    .map(o => o.trim())
    .filter(o => o.length > 0);
}

async function createQuestion(payload) {
  const { type, question, options, correct, answer } = payload;
  if (!type || !question) throw new Error("Savol turi va matni kiritilishi kerak.");

  const q = {
    type: type === 'essay' ? 'essay' : 'test',
    question: question.trim(),
    options: [],
    correct: '',
    answer: answer ? answer.toString().trim() : ''
  };

  if (q.type === 'test') {
    if (!options || !correct) throw new Error("Test savol uchun variantlar va to'g'ri javob kerak.");
    const parsed = parseOptions(options);
    const correctAnswer = correct.toString().trim();
    if (parsed.length < 2) throw new Error("Kamida 2 ta javob variantini kiriting.");
    if (!parsed.includes(correctAnswer)) throw new Error("To'g'ri javob variantlar orasida bo'lishi kerak.");
    q.options = parsed;
    q.correct = correctAnswer;
  }

  return dbInsert(q);
}

function normalizeText(text) {
  return (text || '').toString().trim();
}

function buildQuizResult(q, userAnswer) {
  const normalized = normalizeText(userAnswer);
  let correct = false;
  let message = '';

  if (q.type === 'test') {
    correct = normalized === q.correct;
    message = correct
      ? "To'g'ri javob."
      : `Noto'g'ri. To'g'ri javob: ${q.correct}`;
  } else {
    correct = normalized.length > 0;
    message = correct
      ? `Javob qabul qilindi. Model javob: ${q.answer || 'belgilangan emas'}`
      : "Iltimos, yozma savolga javob yozing.";
  }

  return { id: q.id, type: q.type, question: q.question, userAnswer: normalized, correct, message };
}

// --- REST API ---
app.get('/api/questions', async (req, res) => {
  try {
    const questions = await dbGetAll();
    if (isAdminSecret(req)) return res.json(questions);
    res.json(questions.map(({ id, type, question, options }) => ({ id, type, question, options })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/questions', async (req, res) => {
  if (!isAdminSecret(req)) return res.status(401).json({ error: "Faqat admin savol qo'shishi mumkin." });
  try {
    const question = await createQuestion(req.body);
    res.json({ success: true, question });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/questions/:id', async (req, res) => {
  if (!isAdminSecret(req)) return res.status(401).json({ error: "Faqat admin savol o'chirishi mumkin." });
  try {
    const deleted = await dbDelete(Number(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Savol topilmadi.' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_SECRET) return res.status(400).json({ error: "Admin kaliti o'rnatilmagan." });
  const { secret } = req.body;
  if (!secret) return res.status(400).json({ error: 'Kalit kiriting.' });
  if (secret !== ADMIN_SECRET) return res.status(401).json({ error: "Kalit noto'g'ri." });
  res.json({ success: true });
});

app.post('/api/quiz', async (req, res) => {
  const { answers } = req.body;
  if (!Array.isArray(answers)) return res.status(400).json({ error: 'Answers must be an array.' });
  try {
    const questions = await dbGetAll();
    const results = questions.map(q => {
      const a = answers.find(a => a.id === q.id);
      return buildQuizResult(q, a ? a.answer : '');
    });
    const score = results.filter(r => r.correct && r.type === 'test').length;
    res.json({ total: results.length, score, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Telegram bot ---
function formatQuestionKeyboard(q) {
  if (q.type !== 'test') return { reply_markup: { remove_keyboard: true } };
  return {
    reply_markup: {
      keyboard: q.options.map(o => [o]),
      one_time_keyboard: true,
      resize_keyboard: true
    }
  };
}

async function sendQuizQuestion(bot, chatId, session) {
  const q = await dbGetByIndex(session.index);
  if (!q) {
    bot.sendMessage(chatId, "/quiz orqali qayta urinib ko'ring.");
    quizSessions.delete(chatId);
    return;
  }
  const total = await dbCount();
  const text = `Savol ${session.index + 1}/${total}\n\n${q.question}\n\n` +
    (q.type === 'test' ? 'Variantlardan birini tanlang.' : 'Javobingizni yozib yuboring.');
  bot.sendMessage(chatId, text, formatQuestionKeyboard(q));
}

async function finishQuiz(bot, chatId, session) {
  const total = await dbCount();
  const correctCount = session.results.filter(r => r.correct && r.type === 'test').length;
  const lines = [`Test savollar bo'yicha to'g'ri javoblar: ${correctCount} / ${total}`];
  session.results.forEach(r => {
    lines.push(`\n${r.question}\nSizning javob: ${r.userAnswer || "javob yo'q"}\n${r.message}`);
  });
  bot.sendMessage(chatId, lines.join('\n\n'), { reply_markup: { remove_keyboard: true } });
  quizSessions.delete(chatId);
}

function startTelegramBot() {
  if (!TELEGRAM_TOKEN) {
    console.log('TELEGRAM_TOKEN o\'rnatilmagan.');
    return;
  }

  const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

  const menuKeyboard = {
    reply_markup: {
      keyboard: [
        ['/addtest', '/addessay', '/delete'],
        ['/list', '/quiz', '/cancel'],
        ['/help', '/myid', '/start']
      ],
      resize_keyboard: true,
      one_time_keyboard: false
    }
  };

  const WELCOME_TEXT = name =>
    `Assalomu alaykum, ${name || 'Foydalanuvchi'}!\n\nQuiz botga xush kelibsiz:\n` +
    "/help - yordam\n/myid - Telegram ID\n" +
    "/addtest - test savol\n/addessay - yozma savol\n" +
    "/delete - savol o'chirish\n/list - savollar\n" +
    "/quiz - viktorina boshlash\n/cancel - bekor qilish";

  const HELP_TEXT =
    "Buyruqlar: /start, /help, /myid, /addtest, /addessay, /delete, /list, /quiz, /newquiz, /stop\n" +
    "Savol qo'shish va o'chirish faqat admin uchun.";

  const send = (chatId, text, opts = {}) =>
    bot.sendMessage(chatId, text, { parse_mode: 'Markdown', disable_web_page_preview: true, ...opts });

  const sendMenu = (chatId, text) => send(chatId, text, menuKeyboard);

  const sendList = async chatId => {
    const qs = await dbGetAll();
    if (!qs.length) {
      return send(chatId, "Hozircha savol yo'q. /addtest yoki /addessay bilan savol qo'shing.");
    }
    const list = qs.map(q => q.type === 'test'
      ? `${q.id}. [Test] ${q.question}\nVariantlar: ${q.options.join(', ')}`
      : `${q.id}. [Yozma] ${q.question}`
    ).join('\n\n');
    bot.sendMessage(chatId, list, { disable_web_page_preview: true });
  };

  const startQuiz = async chatId => {
    if (!await dbCount()) {
      return send(chatId, "Hozircha savol yo'q. /addtest yoki /addessay bilan qo'shing.");
    }
    if (quizSessions.has(chatId)) {
      return send(chatId, "Quiz davom etmoqda. /cancel bilan bekor qiling.");
    }
    const session = { chatId, index: 0, results: [] };
    quizSessions.set(chatId, session);
    send(chatId, 'Quiz boshlandi! Har bir savolga javob bering.');
    await sendQuizQuestion(bot, chatId, session);
  };

  const cancelQuiz = chatId => {
    pendingActions.delete(chatId);
    if (!quizSessions.has(chatId)) {
      return send(chatId, "Faol quiz yo'q. /quiz bilan boshlang.");
    }
    quizSessions.delete(chatId);
    bot.sendMessage(chatId, 'Quiz bekor qilindi.', { reply_markup: { remove_keyboard: true } });
  };

  const handlePendingAction = async msg => {
    const chatId = msg.chat.id;
    const action = pendingActions.get(chatId);
    if (!action) return false;

    if (!isAdmin(msg)) {
      send(chatId, 'Faqat admin bajara oladi.');
      pendingActions.delete(chatId);
      return true;
    }

    const text = normalizeText(msg.text);

    if (action.type === 'addtest') {
      const parts = text.split('|').map(p => p.trim());
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        send(chatId, "Format noto'g'ri. Misol: Savol | javob1,javob2 | to'g'ri javob");
        return true;
      }
      try {
        const q = await createQuestion({ type: 'test', question: parts[0], options: parts[1], correct: parts[2] });
        send(chatId, `✅ Test savol qo'shildi: ${q.question}`);
        pendingActions.delete(chatId);
      } catch (e) {
        send(chatId, `❌ Xatolik: ${e.message}`);
      }
      return true;
    }

    if (action.type === 'addessay') {
      const parts = text.split('|').map(p => p.trim());
      if (!parts[0]) {
        send(chatId, "Format noto'g'ri. Misol: Savol | javob");
        return true;
      }
      try {
        const q = await createQuestion({ type: 'essay', question: parts[0], answer: parts[1] || '' });
        send(chatId, `✅ Yozma savol qo'shildi: ${q.question}`);
        pendingActions.delete(chatId);
      } catch (e) {
        send(chatId, `❌ Xatolik: ${e.message}`);
      }
      return true;
    }

    if (action.type === 'delete') {
      const id = Number(text);
      if (!id) {
        send(chatId, 'ID raqamini yuboring. Masalan: 6');
        return true;
      }
      const deleted = await dbDelete(id);
      if (!deleted) {
        send(chatId, `Savol topilmadi: ${id}`);
        return true;
      }
      send(chatId, `✅ Savol o'chirildi: ${id}`);
      pendingActions.delete(chatId);
      return true;
    }

    pendingActions.delete(chatId);
    return false;
  };

  bot.setMyCommands([
    { command: 'start',    description: 'Botni boshlash' },
    { command: 'help',     description: 'Yordam' },
    { command: 'addtest',  description: "Test savol qo'shish" },
    { command: 'addessay', description: "Yozma savol qo'shish" },
    { command: 'delete',   description: "Savolni o'chirish" },
    { command: 'list',     description: "Savollar ro'yxati" },
    { command: 'quiz',     description: 'Quizni boshlash' },
    { command: 'cancel',   description: 'Quizni bekor qilish' }
  ]).catch(() => {});

  bot.onText(/\/start/i,   msg => sendMenu(msg.chat.id, WELCOME_TEXT(msg.from.first_name)));
  bot.onText(/\/help/i,    msg => sendMenu(msg.chat.id, HELP_TEXT));
  bot.onText(/\/myid/i,    msg => send(msg.chat.id, `Sizning Telegram IDingiz: \`${msg.from.id}\``));
  bot.onText(/\/list/i,    msg => sendList(msg.chat.id));
  bot.onText(/\/quizzes/i, msg => sendList(msg.chat.id));
  bot.onText(/^\/quiz(@\w+)?$/i,    msg => startQuiz(msg.chat.id));
  bot.onText(/^\/newquiz(@\w+)?$/i, msg => startQuiz(msg.chat.id));
  bot.onText(/\/cancel/i,  msg => cancelQuiz(msg.chat.id));
  bot.onText(/\/stop/i,    msg => cancelQuiz(msg.chat.id));

  bot.onText(/^\/addtest$/i, msg => {
    if (!requireAdmin(bot, msg)) return;
    pendingActions.set(msg.chat.id, { type: 'addtest' });
    send(msg.chat.id,
      "*📝 Test savol qo'shish*\n\n" +
      "Format:\n`Savol | variant1,variant2,variant3 | to'g'ri variant`");
  });

  bot.onText(/\/addtest\s+(.+)/i, async (msg, match) => {
    if (!requireAdmin(bot, msg)) return;
    const parts = (match[1] || '').split('|').map(p => p.trim());
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return send(msg.chat.id, "Format: Savol | variant1,variant2 | to'g'ri variant");
    }
    try {
      const q = await createQuestion({ type: 'test', question: parts[0], options: parts[1], correct: parts[2] });
      send(msg.chat.id, `✅ Test savol qo'shildi: ${q.question}`);
    } catch (e) {
      send(msg.chat.id, `❌ ${e.message}`);
    }
  });

  bot.onText(/^\/addessay$/i, msg => {
    if (!requireAdmin(bot, msg)) return;
    pendingActions.set(msg.chat.id, { type: 'addessay' });
    send(msg.chat.id,
      "*📝 Yozma savol qo'shish*\n\n" +
      "Format:\n`Savol | model javob`\n\nJavob ixtiyoriy.");
  });

  bot.onText(/\/addessay\s+(.+)/i, async (msg, match) => {
    if (!requireAdmin(bot, msg)) return;
    const parts = (match[1] || '').split('|').map(p => p.trim());
    if (!parts[0]) return send(msg.chat.id, 'Format: Savol | javob');
    try {
      const q = await createQuestion({ type: 'essay', question: parts[0], answer: parts[1] || '' });
      send(msg.chat.id, `✅ Yozma savol qo'shildi: ${q.question}`);
    } catch (e) {
      send(msg.chat.id, `❌ ${e.message}`);
    }
  });

  bot.onText(/^\/delete$/i, msg => {
    if (!requireAdmin(bot, msg)) return;
    pendingActions.set(msg.chat.id, { type: 'delete' });
    send(msg.chat.id, "*🗑️ Savol o'chirish*\n\nSavol ID raqamini yuboring. Masalan: `6`");
  });

  bot.onText(/\/delete\s+(\d+)/i, async (msg, match) => {
    if (!requireAdmin(bot, msg)) return;
    const deleted = await dbDelete(Number(match[1]));
    if (!deleted) return send(msg.chat.id, `Savol topilmadi: ${match[1]}`);
    send(msg.chat.id, `✅ Savol o'chirildi: ${match[1]}`);
  });

  bot.on('callback_query', async query => {
    const chatId = query.message.chat.id;
    await bot.answerCallbackQuery(query.id);
    switch (query.data) {
      case '/start':  sendMenu(chatId, WELCOME_TEXT(query.from.first_name)); break;
      case '/help':   sendMenu(chatId, HELP_TEXT); break;
      case '/myid':   bot.sendMessage(chatId, `ID: ${query.from.id}`); break;
      case '/list':   await sendList(chatId); break;
      case '/quiz':   await startQuiz(chatId); break;
      case '/cancel': cancelQuiz(chatId); break;
      default:        bot.sendMessage(chatId, '/help ni bosing.');
    }
  });

  bot.on('message', async msg => {
    const chatId = msg.chat.id;
    const text = normalizeText(msg.text);
    if (!text) return;
    if (await handlePendingAction(msg)) return;
    if (text.startsWith('/')) return;

    const session = quizSessions.get(chatId);
    if (!session) return;

    const q = await dbGetByIndex(session.index);
    if (!q) { quizSessions.delete(chatId); return; }

    const result = buildQuizResult(q, text);
    session.results.push(result);

    if (q.type === 'test') {
      bot.sendMessage(chatId, result.correct ? "Javob to'g'ri! ✅" : result.message);
    } else {
      bot.sendMessage(chatId, `Javob qabul qilindi. Model javob: ${q.answer || 'belgilangan emas'}`);
    }

    session.index += 1;
    const total = await dbCount();
    if (session.index < total) {
      await sendQuizQuestion(bot, chatId, session);
    } else {
      await finishQuiz(bot, chatId, session);
    }
  });

  console.log('Telegram bot ishga tushdi.');
}

// --- Ishga tushirish ---
const port = process.env.PORT || 3000;

initDb()
  .then(() => {
    startTelegramBot();
    app.listen(port, () => console.log(`Server http://localhost:${port} da ishlayapti`));
  })
  .catch(err => {
    console.error('DB ulanish xatosi:', err.message);
    process.exit(1);
  });
