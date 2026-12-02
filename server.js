'use strict';

const express = require('express');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false } });

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';

if (!DASHBOARD_PASSWORD || DASHBOARD_PASSWORD.length < 16) {
  console.error('Set DASHBOARD_PASSWORD in .env (at least 16 characters).');
  process.exit(1);
}
if (TRUST_PROXY) app.set('trust proxy', 1);

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

let bot = null;
let state = 'offline';
let currentConfig = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let startedAt = null;
let lastDisconnect = '';
let manualStop = true;
let generation = 0;
let logs = [];

function log(message, level = 'info') {
  const entry = { time: new Date().toISOString(), message: String(message).slice(0, 500), level };
  logs.push(entry);
  if (logs.length > 250) logs.shift();
  io.emit('log', entry);
  console.log(`[${entry.level}] ${entry.message}`);
}

function setState(next) {
  state = next;
  io.emit('state', snapshot());
}

function snapshot() {
  return {
    state,
    host: currentConfig?.host || '',
    port: currentConfig?.port || '',
    username: currentConfig?.username || '',
    version: '26.2',
    protocol: 776,
    uptimeSeconds: startedAt && state === 'online'
      ? Math.floor((Date.now() - startedAt) / 1000) : 0,
    reconnectAttempts,
    lastDisconnect
  };
}

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function authorized(req) {
  return safeEqual(req.get('x-dashboard-token'), DASHBOARD_PASSWORD);
}
function requireAuth(req, res, next) {
  if (!authorized(req)) return res.status(401).json({ error: 'Неверный пароль панели' });
  next();
}

app.post('/api/login', (req, res) => {
  if (!safeEqual(req.body?.password, DASHBOARD_PASSWORD)) {
    return res.status(401).json({ error: 'Неверный пароль' });
  }
  res.json({ ok: true, token: DASHBOARD_PASSWORD });
});

app.get('/api/status', requireAuth, (req, res) => res.json(snapshot()));
app.get('/api/logs', requireAuth, (req, res) => res.json(logs));

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function stopBot(reason = 'Остановлено пользователем', preserveConfig = false) {
  manualStop = true;
  generation++;
  clearReconnect();
  const old = bot;
  bot = null;
  startedAt = null;
  if (old) {
    try { old.removeAllListeners(); old.quit(reason); } catch (_) {
      try { old.end(reason); } catch (_) {}
    }
  }
  if (!preserveConfig) currentConfig = null;
  log(reason);
  setState('offline');
}

function scheduleReconnect(myGeneration) {
  if (manualStop || myGeneration !== generation || !currentConfig) return;
  clearReconnect();
  reconnectAttempts++;
  const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
  log(`Повторное подключение через ${Math.ceil(delay / 1000)} сек. (попытка ${reconnectAttempts})`, 'warn');
  setState('reconnecting');
  reconnectTimer = setTimeout(() => {
    if (!manualStop && myGeneration === generation) connectBot(myGeneration);
  }, delay);
}

function connectBot(myGeneration) {
  if (manualStop || myGeneration !== generation || !currentConfig) return;
  if (bot) {
    try { bot.removeAllListeners(); bot.end('Replacing stale connection'); } catch (_) {}
    bot = null;
  }

  setState(reconnectAttempts ? 'reconnecting' : 'connecting');
  const cfg = currentConfig;
  log(`Подключение к ${cfg.host}:${cfg.port} (Minecraft Java ${cfg.version})`);

  try {
    const options = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      version: '26.2',
      auth: cfg.auth === 'microsoft' ? 'microsoft' : 'offline',
      hideErrors: false,
      checkTimeoutInterval: 30000,
      profilesFolder: path.join(__dirname, '.auth-cache')
    };

    const newBot = mineflayer.createBot(options);
    bot = newBot;

    newBot.once('login', () => {
      if (myGeneration !== generation) return;
      log('Вход на сервер выполнен, ожидаю появления персонажа');
    });

    newBot.once('spawn', () => {
      if (myGeneration !== generation) return;
      reconnectAttempts = 0;
      startedAt = Date.now();
      lastDisconnect = '';
      setState('online');
      log('Бот появился в мире и находится в AFK-режиме');
    });

    newBot.on('kicked', (reason) => {
      if (myGeneration !== generation) return;
      lastDisconnect = typeof reason === 'string' ? reason : JSON.stringify(reason);
      log(`Сервер отключил бота: ${lastDisconnect}`, 'warn');
    });

    newBot.on('error', (err) => {
      if (myGeneration !== generation) return;
      lastDisconnect = err?.message || String(err);
      log(`Ошибка соединения: ${lastDisconnect}`, 'error');
    });

    newBot.on('end', (reason) => {
      if (myGeneration !== generation) return;
      log(`Соединение завершено: ${reason || 'причина не указана'}`, 'warn');
      if (bot === newBot) bot = null;
      startedAt = null;
      scheduleReconnect(myGeneration);
    });
  } catch (err) {
    lastDisconnect = err?.message || String(err);
    log(`Не удалось создать подключение: ${lastDisconnect}`, 'error');
    scheduleReconnect(myGeneration);
  }
}

app.post('/api/connect', requireAuth, (req, res) => {
  const { host, port, username, auth } = req.body || {};
  const cleanHost = String(host || '').trim();
  const cleanUsername = String(username || '').trim();
  const cleanPort = Number(port || 25565);

  if (!cleanHost || cleanHost.length > 253 || /[\s/]/.test(cleanHost)) {
    return res.status(400).json({ error: 'Укажи корректный адрес сервера' });
  }
  if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
    return res.status(400).json({ error: 'Порт должен быть числом от 1 до 65535' });
  }
  if (!cleanUsername || cleanUsername.length > 16) {
    return res.status(400).json({ error: 'Укажи ник длиной до 16 символов' });
  }
  if (auth !== 'offline' && auth !== 'microsoft') {
    return res.status(400).json({ error: 'Неизвестный режим авторизации' });
  }

  stopBot('Предыдущее подключение остановлено', true);
  currentConfig = {
    host: cleanHost, port: cleanPort, username: cleanUsername,
    auth, version: '26.2'
  };
  manualStop = false;
  reconnectAttempts = 0;
  generation++;
  const myGeneration = generation;
  log(`Запрошено подключение: ${cleanHost}:${cleanPort}`);
  connectBot(myGeneration);
  res.json({ ok: true, message: 'Подключение запущено' });
});

app.post('/api/disconnect', requireAuth, (req, res) => {
  stopBot('Бот остановлен пользователем');
  res.json({ ok: true });
});

app.post('/api/clear-logs', requireAuth, (req, res) => {
  logs = [];
  io.emit('logs-cleared');
  res.json({ ok: true });
});

io.use((socket, next) => {
  if (!safeEqual(socket.handshake.auth?.token, DASHBOARD_PASSWORD)) {
    return next(new Error('Unauthorized'));
  }
  next();
});
io.on('connection', socket => {
  socket.emit('initial', { status: snapshot(), logs });
});

server.listen(PORT, HOST, () => {
  console.log(`AFK Station listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  stopBot('Процесс сервера завершает работу');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', err => log(`Необработанная ошибка: ${err.stack || err}`, 'error'));
process.on('unhandledRejection', err => log(`Необработанный отказ: ${err}`, 'error'));
