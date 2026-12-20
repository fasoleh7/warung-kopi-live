const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const tiktokLib = require('tiktok-live-connector');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const loadEnvFile = (filePath) => {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separatorIndex = line.indexOf('=');
    if (separatorIndex < 1) continue;
    const name = line.slice(0, separatorIndex).trim();
    let value = line.slice(separatorIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[name]) process.env[name] = value;
  }
};

loadEnvFile(path.join(__dirname, '9router.env'));
loadEnvFile(path.join(__dirname, '.env'));

const TikTokConnection = tiktokLib.TikTokLiveConnection || tiktokLib.WebcastPushConnection || tiktokLib;
const WebcastEvent = tiktokLib.WebcastEvent || {};

const APP_VERSION = 'v2.7';
const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MAX_QUEUE = 96;
const VISIBLE_LIMIT = 12;
const HAPPY_HOUR_TARGET = 500;
const STATS_FILE = path.join(__dirname, 'stats.json');

let currentUsername = process.env.TIKTOK_USERNAME || '';
let tiktokConnection = null;
let isTikTokConnected = false;
let isConnecting = false;

let serverQueue = [];
let sessionVipCoins = new Map();
let jackpotWinners = [];
let totalServedCount = 0;
let totalQueueCount = 0;
let tapProgress = 0;
let happyHourUntil = 0;
let lastTikTokConnectAttemptAt = 0;

let queueDirty = false;
let totalActivity = 0;
const pendingGiftCombos = new Map();
const processedFinalGiftCombos = new Set();
const giftUserCombos = new Map();
let giftEventSequence = 0;

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

function loadStats() {
  try {
    if (!fs.existsSync(STATS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    totalServedCount = Number(raw.totalServedCount) || 0;
    jackpotWinners = Array.isArray(raw.jackpotWinners) ? raw.jackpotWinners.slice(0, 10) : [];
    if (Array.isArray(raw.topVips)) {
      raw.topVips.forEach((v) => {
        if (v?.username) sessionVipCoins.set(v.username.toLowerCase(), { username: v.username, coins: Number(v.coins) || 0 });
      });
    }
  } catch {}
}

let saveTimer = null;
function scheduleSaveStats() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const data = {
        totalServedCount,
        jackpotWinners: jackpotWinners.slice(0, 10),
        topVips: Array.from(sessionVipCoins.values()).sort((a, b) => b.coins - a.coins).slice(0, 15)
      };
      fs.writeFileSync(STATS_FILE, JSON.stringify(data, null, 2));
    } catch {}
  }, 1500);
}

loadStats();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  etag: true,
  setHeaders(res, filePath) {
    const fileName = path.basename(filePath).toLowerCase();
    if (fileName === 'index.html' || fileName === 'controller.html') {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (path.extname(filePath).toLowerCase() === '.glb') {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (fileName === 'three.min.js') {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  }
}));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    version: APP_VERSION,
    uptimeSeconds: Math.round(process.uptime()),
    queueLength: serverQueue.length,
    tiktokConnected: isTikTokConnected,
    target: currentUsername || null
  });
});

app.get(['/controller', '/kontrol'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'controller.html'));
});

function logClean(msg) {
  totalActivity++;
  if (totalActivity % 100 === 0) {
    console.clear();
    console.log(`🚀 Warkop [${APP_VERSION}] | Target: @${currentUsername || '-'} | Antrean: ${serverQueue.length}/${MAX_QUEUE} | Terjual: ${totalServedCount}`);
  }
  console.log(msg);
}

function getTopVips() {
  return Array.from(sessionVipCoins.values())
    .sort((a, b) => b.coins - a.coins)
    .slice(0, 3);
}

function isHappyHourActive() {
  return Date.now() < happyHourUntil;
}

function addTaps(count) {
  const added = Math.max(1, Number(count) || 1);
  if (isHappyHourActive()) return;

  tapProgress += added;
  if (tapProgress >= HAPPY_HOUR_TARGET) {
    tapProgress = 0;
    happyHourUntil = Date.now() + 30000;
    io.emit('queueEvent', {
      type: 'happyHour',
      duration: 30
    });
  }
  queueDirty = true;
}

function sortVipQueue() {
  if (serverQueue.length <= 2) return;
  const serving = serverQueue[0];
  const rest = serverQueue.slice(1);

  const vips = rest.filter((item) => item.isVip);
  const regulars = rest.filter((item) => !item.isVip);

  vips.sort((a, b) => {
    if (b.giftValue !== a.giftValue) return b.giftValue - a.giftValue;
    if (b.combo !== a.combo) return b.combo - a.combo;
    return a.createdAt - b.createdAt;
  });

  serverQueue = [serving, ...vips, ...regulars];
}

function enqueueOrder({ username, comment, isVip = false, giftName = '', giftValue = 0, displayName = '', identityKey = '' }) {
  const cleanUser = String(displayName || username || 'penonton').trim();
  const cleanDisplayName = cleanUser;
  const userKey = String(identityKey || cleanUser).toLowerCase();
  const findQueueIndex = () =>
    serverQueue.findIndex((item) => String(item.identityKey || item.username).toLowerCase() === userKey);
  const cleanComment = String(comment || '').trim().slice(0, 90);
  if (!cleanComment) return;
  totalQueueCount++;

  const prevIndex = findQueueIndex();

  if (isVip) {
    const coins = Math.max(1, Number(giftValue) || 1);

    const prevRecord = sessionVipCoins.get(userKey) || { username: cleanDisplayName, coins: 0 };
    prevRecord.username = cleanDisplayName;
    prevRecord.coins += coins;
    sessionVipCoins.set(userKey, prevRecord);
    scheduleSaveStats();

    if (prevIndex !== -1) {
      const item = serverQueue[prevIndex];
      item.isVip = true;
      item.giftValue = (item.giftValue || 0) + coins;
      item.giftName = giftName || item.giftName;
      item.comment = `👑 ${item.giftValue} Koin (${giftName})`;
      item.combo += 1;
      item.hasAura = item.giftValue >= 50 || item.hasAura;
      item.updatedAt = Date.now();
    } else {
      serverQueue.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        username: cleanDisplayName,
        displayName: cleanDisplayName,
        identityKey: userKey,
        comment: cleanComment,
        isVip: true,
        giftName,
        giftValue: coins,
        combo: 1,
        hasAura: coins >= 50,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
    }

    if (coins >= 100 && serverQueue.length > 1) {
      serverQueue.forEach((qItem) => {
        if (!qItem.isVip) {
          qItem.isVip = true;
          qItem.giftValue = 1;
          qItem.giftName = `Traktiran @${cleanUser}`;
          qItem.comment = `🎁 Ditraktir @${cleanUser}!`;
        }
      });
      io.emit('queueEvent', {
        type: 'treatAll',
        username: cleanUser,
        coins,
        count: serverQueue.length
      });
    } else {
      sortVipQueue();
      const newIndex = serverQueue.findIndex((item) => String(item.identityKey || item.username).toLowerCase() === userKey);
      io.emit('queueEvent', {
        type: 'vip',
        username: cleanUser,
        coins,
        totalCoins: prevRecord.coins,
        rank: newIndex + 1
      });
    }
  } else {
    if (prevIndex !== -1) {
      const item = serverQueue[prevIndex];
      item.comment = cleanComment;
      item.combo += 1;
      item.updatedAt = Date.now();

      if (!item.isVip) {
        const shouldAdvance = item.combo <= 10 || item.combo % 10 === 0;
        if (shouldAdvance && prevIndex > 1 && !serverQueue[prevIndex - 1].isVip) {
          [serverQueue[prevIndex - 1], serverQueue[prevIndex]] = [serverQueue[prevIndex], serverQueue[prevIndex - 1]];
          io.emit('queueEvent', {
            type: 'overtake',
            username: cleanUser,
            combo: item.combo,
            rank: prevIndex
          });
        }
      }
    } else {
      serverQueue.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        username: cleanDisplayName,
        displayName: cleanDisplayName,
        identityKey: userKey,
        comment: cleanComment,
        isVip: false,
        giftName: '',
        giftValue: 0,
        combo: 1,
        hasAura: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
    }
  }

  while (serverQueue.length > MAX_QUEUE) {
    const oldestRegIdx = serverQueue.findIndex((item) => !item.isVip);
    if (oldestRegIdx !== -1) serverQueue.splice(oldestRegIdx, 1);
    else serverQueue.pop();
  }

  queueDirty = true;
}

let lastQueueSyncAt = 0;
setInterval(() => {
  const happyHourActive = isHappyHourActive();
  const syncInterval = happyHourActive ? 250 : 750;
  if (!queueDirty && !happyHourActive) return;
  if (Date.now() - lastQueueSyncAt < syncInterval) return;

  queueDirty = false;
  lastQueueSyncAt = Date.now();
  io.emit('queueSync', {
    version: APP_VERSION,
    total: totalQueueCount,
    max: MAX_QUEUE,
    servedCount: totalServedCount,
    tapProgress,
    tapTarget: HAPPY_HOUR_TARGET,
    happyHourRemaining: Math.max(0, Math.ceil((happyHourUntil - Date.now()) / 1000)),
    topVips: getTopVips(),
    jackpotWinners: jackpotWinners.slice(0, 5),
    visibleQueue: serverQueue.slice(0, VISIBLE_LIMIT)
  });
}, 250);

function connectTikTokLive(username, force = false) {
  if (!username) {
    io.emit('tiktokStatus', { connected: false, username: '', message: 'ISI USERNAME TIKTOK' });
    return;
  }

  const now = Date.now();
  if (!force && now - lastTikTokConnectAttemptAt < 30_000) {
    io.emit('tiktokStatus', {
      connected: isTikTokConnected,
      username: currentUsername,
      message: 'COBA LAGI DALAM 30 DETIK'
    });
    return;
  }
  lastTikTokConnectAttemptAt = now;

  if (!force && currentUsername.toLowerCase() === username.toLowerCase() && (isTikTokConnected || isConnecting)) {
    io.emit('tiktokStatus', {
      connected: isTikTokConnected,
      username: currentUsername,
      message: isTikTokConnected ? '' : `MENGHUBUNGKAN @${currentUsername}...`
    });
    return;
  }

  if (tiktokConnection) {
    try { tiktokConnection.disconnect(); } catch {}
    tiktokConnection = null;
  }

  currentUsername = username;
  isTikTokConnected = false;
  isConnecting = true;

  logClean(`🔄 Menghubungkan ke Live @${username}...`);
  io.emit('tiktokStatus', { connected: false, username, message: `MENGHUBUNGKAN @${username}...` });

  const conn = new TikTokConnection(username, {
    processInitialData: false,
    enableExtendedGiftInfo: true,
    requestPollingIntervalMs: 1500
  });
  tiktokConnection = conn;

  conn.connect()
    .then((state) => {
      if (tiktokConnection !== conn) return;
      isConnecting = false;
      isTikTokConnected = true;
      logClean(`✅ Terhubung ke Live @${username} (Room: ${state?.roomId || '-'})`);
      io.emit('tiktokStatus', { connected: true, username });
    })
    .catch((err) => {
      if (tiktokConnection !== conn) return;
      isConnecting = false;
      isTikTokConnected = false;
      logClean(`❌ Gagal @${username}: ${err.message}`);
      io.emit('tiktokStatus', { connected: false, username, message: `GAGAL: ${err.message.slice(0, 28)}` });
    });

  const handleChat = (data) => {
    const senderKey =
      data?.user?.uniqueId || data?.uniqueId || data?.user?.displayId || data?.user?.nickname || data?.nickname || 'penonton';
    const senderDisplay =
      data?.user?.nickname || data?.nickname || data?.user?.displayId || data?.user?.uniqueId || data?.uniqueId || senderKey;
    const comment = data?.content || data?.comment || data?.text || data?.message || '';
    if (!String(comment).trim()) return;

    logClean(`💬 ${senderDisplay} (@${senderKey}): ${String(comment).slice(0, 45)}`);
    const songMatch = String(comment).trim().match(/^!(?:play|lagu|req)\s+(.{1,80})/i);
    if (songMatch) {
      requestSong(senderKey, senderDisplay, songMatch[1]);
      return;
    }
    enqueueOrder({ username: senderKey, displayName: senderDisplay, identityKey: senderKey, comment: String(comment), isVip: false });
  };

  const recentViewerJoins = new Map();
  const handleMember = (data) => {
    const username =
      data?.user?.uniqueId ||
      data?.uniqueId ||
      data?.user?.displayId ||
      data?.user?.nickname ||
      data?.nickname ||
      '';
    if (!username) return;
    const now = Date.now();
    const lastJoin = recentViewerJoins.get(username);
    if (lastJoin && now - lastJoin < 15_000) return;
    recentViewerJoins.set(username, now);
    const displayName =
      data?.user?.nickname ||
      data?.nickname ||
      data?.user?.displayId ||
      username;
    io.emit('viewerJoined', { username, displayName, hasQueue: serverQueue.length > 0 });
  };

  const handleGift = (data) => {
    const senderKey =
      data?.user?.uniqueId || data?.uniqueId || data?.user?.displayId || data?.user?.nickname || data?.nickname || 'sultan';
    const senderDisplay =
      data?.user?.nickname || data?.nickname || data?.user?.displayId || data?.user?.uniqueId || data?.uniqueId || senderKey;
    const sender = senderDisplay;
    const giftId = data?.giftId || data?.giftDetails?.giftId || data?.extendedGiftInfo?.id || 'unknown';
    const groupId = String(data?.groupId || '');
    const giftInfo = data?.extendedGiftInfo || {};
    console.log('[GIFT RAW]', JSON.stringify({
      giftType: data?.giftType ?? data?.giftDetails?.giftType,
      repeatCount: data?.repeatCount,
      repeatEnd: data?.repeatEnd,
      groupId: data?.groupId,
      giftId: data?.giftId,
      diamondCount: data?.diamondCount ?? data?.giftDetails?.diamondCount ?? giftInfo.diamond_count,
      name: data?.giftName ?? giftInfo.name
    }));

    const processGift = (giftData) => {
      const repeatCount = Math.max(1, Number(giftData?.repeatCount) || 1);
      const giftName =
        giftData?.giftDetails?.giftName ||
        giftData?.giftName ||
        giftData?.extendedGiftInfo?.name ||
        giftData?.extendedGiftInfo?.giftName ||
        'Gift';
      const diamondCount =
        Number(giftData?.giftDetails?.diamondCount) ||
        Number(giftData?.diamondCount) ||
        Number(giftData?.giftDetails?.diamond_count) ||
        Number(giftData?.extendedGiftInfo?.diamondCount) ||
        Number(giftData?.extendedGiftInfo?.diamond_count) ||
        0;

      if (!diamondCount) {
        console.warn('[GIFT] Nilai diamond tidak ditemukan:', { giftName, giftId: giftData?.giftId });
        return;
      }

      const totalCoins = diamondCount * repeatCount;
      logClean(`👑 [VIP] @${sender}: ${repeatCount}x ${giftName} (${totalCoins} koin)`);
      enqueueOrder({
        username: senderKey,
        displayName: senderDisplay,
        identityKey: senderKey,
        comment: `Kirim ${repeatCount}x ${giftName} (${totalCoins} koin)!`,
        isVip: true,
        giftName: repeatCount > 1 ? `${repeatCount}x ${giftName}` : giftName,
        giftValue: totalCoins
      });
    };

    if (data?.isSimulation) {
      processGift(data);
      return;
    }

    const comboKey = `${senderKey.toLowerCase()}:${giftId}`;
    const repeatEnd = Boolean(data?.repeatEnd);
    const stableGroup = groupId && groupId !== '0'
      ? groupId
      : String(data?.msgId || data?.commonMsgId || '');
    const finalDedupeKey = `${comboKey}:${stableGroup || 'ungrouped'}`;
    if (repeatEnd && stableGroup && processedFinalGiftCombos.has(finalDedupeKey)) return;
    if (repeatEnd && stableGroup) {
      processedFinalGiftCombos.add(finalDedupeKey);
      setTimeout(() => processedFinalGiftCombos.delete(finalDedupeKey), 30_000);
    }
    let combo = giftUserCombos.get(comboKey);
    if (!combo) {
      combo = { groups: new Map(), timer: null };
      giftUserCombos.set(comboKey, combo);
      comboCreatedAt.set(comboKey, Date.now());
    }

    const groupKey = stableGroup || `event-${++giftEventSequence}`;
    combo.groups.set(groupKey, {
      data,
      count: Math.max(1, Number(data?.repeatCount) || 1)
    });

    if (combo.timer) clearTimeout(combo.timer);
    const settleDelay = repeatEnd ? 800 : 12000;
    combo.timer = setTimeout(() => {
      const current = giftUserCombos.get(comboKey);
      if (!current) return;
      giftUserCombos.delete(comboKey);

      let totalCount = 0;
      let representative = null;
      current.groups.forEach(({ data: groupData, count }) => {
        totalCount += count;
        representative = groupData;
      });
      if (!representative) return;
      processGift({ ...representative, repeatCount: totalCount });
      comboCreatedAt.delete(comboKey);
    }, settleDelay);
  };

  const handleLike = (data) => {
    const likeCount = Number(data?.likeCount) || 1;
    addTaps(likeCount);
  };

  const chatEvent = WebcastEvent.CHAT || 'chat';
  const giftEvent = WebcastEvent.GIFT || 'gift';
  const likeEvent = WebcastEvent.LIKE || 'like';
  const memberEvent = WebcastEvent.MEMBER || 'member';

  conn.on(chatEvent, handleChat);
  if (chatEvent !== 'chat') conn.on('chat', handleChat);

  conn.on(memberEvent, handleMember);
  if (memberEvent !== 'member') conn.on('member', handleMember);

  conn.on(giftEvent, handleGift);
  if (giftEvent !== 'gift') conn.on('gift', handleGift);

  conn.on(likeEvent, handleLike);
  if (likeEvent !== 'like') conn.on('like', handleLike);

  conn.on('disconnected', () => {
    if (tiktokConnection !== conn) return;
    isConnecting = false;
    isTikTokConnected = false;
    logClean(`⚠️ Live @${username} terputus.`);
    io.emit('tiktokStatus', { connected: false, username, message: 'LIVE TERPUTUS' });
  });

  conn.on('error', (err) => logClean(`⚠️ [Error]: ${err?.message || err}`));
}

app.post('/api/target', (req, res) => {
  const newUser = String(req.body?.username || '').replace(/^@/, '').trim();
  if (!newUser) return res.status(400).json({ ok: false });
  connectTikTokLive(newUser, false);
  res.json({ ok: true, username: newUser });
});

const TTS_CACHE_LIMIT = 40;
const TTS_CACHE_TTL_MS = 30 * 60 * 1000;
const ttsCache = new Map();
const COMBO_CLEANUP_INTERVAL_MS = 60_000;
const COMBO_MAX_AGE_MS = 15 * 60 * 1000;
const comboCreatedAt = new Map();

setInterval(() => {
  const now = Date.now();

  for (const [key, expiresAt] of ttsCache) {
    if (expiresAt.expiresAt <= now) ttsCache.delete(key);
  }

  for (const [key, combo] of giftUserCombos) {
    const createdAt = comboCreatedAt.get(key) || 0;
    if (createdAt && now - createdAt > COMBO_MAX_AGE_MS) {
      if (combo.timer) clearTimeout(combo.timer);
      giftUserCombos.delete(key);
      comboCreatedAt.delete(key);
    }
  }

  for (const [key, pending] of pendingGiftCombos) {
    if (pending.createdAt && now - pending.createdAt > COMBO_MAX_AGE_MS) {
      clearTimeout(pending.timer);
      pendingGiftCombos.delete(key);
    }
  }
}, COMBO_CLEANUP_INTERVAL_MS).unref();
const TTS_GUARD_VOICE = process.env.TTS_GUARD_VOICE || process.env.TTS_VOICE || 'id-ID-ArdiNeural';
const TTS_CUSTOMER_VOICE = process.env.TTS_CUSTOMER_VOICE || 'id-ID-GadisNeural';
const NINEROUTER_URL = (process.env.NINEROUTER_URL || 'http://127.0.0.1:20128/v1').replace(/\/+$/, '');
const NINEROUTER_KEY = process.env.NINEROUTER_KEY || process.env.NINE_ROUTER_API_KEY || '';
const NINEROUTER_TTS_URL = (process.env.NINEROUTER_TTS_URL || 'http://localhost:20128/v1/audio/speech').replace(/\/+$/, '');
const NINEROUTER_CHAT_MODEL = process.env.NINEROUTER_CHAT_MODEL || 'Roblox';
const BACKUP_CHAT_URL = (process.env.BACKUP_CHAT_URL || '').replace(/\/+$/, '');
const BACKUP_CHAT_KEY = process.env.BACKUP_CHAT_KEY || '';
const BACKUP_CHAT_MODEL = process.env.BACKUP_CHAT_MODEL || '';

function parseChatCompletionText(responseText) {
  try {
    const data = JSON.parse(responseText);
    return String(data?.choices?.[0]?.message?.content || '').trim();
  } catch {
    const chunks = [];
    for (const line of responseText.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const event = JSON.parse(payload);
        const delta = event?.choices?.[0]?.delta?.content;
        const message = event?.choices?.[0]?.message?.content;
        if (delta) chunks.push(delta);
        if (message) chunks.push(message);
      } catch {}
    }
    return chunks.join('').trim();
  }
}

function parseGuardAiResult(text) {
  const raw = String(text || '').trim();
  if (!raw) return { reply: '', orderName: '', orderIcon: '', orderRarity: '' };

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : raw;
    const jsonStart = candidate.indexOf('{');
    const jsonEnd = candidate.lastIndexOf('}');
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        parsed = JSON.parse(candidate.slice(jsonStart, jsonEnd + 1));
      } catch {}
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { reply: raw.slice(0, 220), orderName: '', orderIcon: '', orderRarity: '' };
  }

  const order = parsed.order && typeof parsed.order === 'object' ? parsed.order : {};
  const allowedRarities = new Set(['COMMON', 'UNCOMMON', 'RARE', 'LEGEND', 'ZONK', 'VIP', 'CUSTOM', 'AI']);
  const rarity = String(order.rarity || parsed.orderRarity || 'AI').toUpperCase();
  return {
    reply: String(parsed.reply || parsed.message || '').trim().slice(0, 220),
    orderName: String(order.name || parsed.orderName || parsed.menuName || parsed.menu || '').trim().slice(0, 100),
    orderIcon: String(order.icon || parsed.orderIcon || '🍽️').trim().slice(0, 8),
    orderRarity: allowedRarities.has(rarity) ? rarity : 'AI'
  };
}

async function callBackupChat(messages) {
  if (!BACKUP_CHAT_URL || !BACKUP_CHAT_MODEL) return '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7_000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (BACKUP_CHAT_KEY) headers.Authorization = `Bearer ${BACKUP_CHAT_KEY}`;
    const response = await fetch(`${BACKUP_CHAT_URL}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: BACKUP_CHAT_MODEL,
        temperature: 0.8,
        max_tokens: 80,
        messages
      }),
      signal: controller.signal
    });
    if (!response.ok) return '';
    return parseChatCompletionText(await response.text()).slice(0, 4000);
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

app.post('/api/guard-reply', async (req, res) => {
  const username = String(req.body?.displayName || req.body?.username || 'Pelanggan').replace(/^@/, '').trim().slice(0, 40);
  const comment = String(req.body?.comment || '').trim().slice(0, 180);
  const guardName = String(req.body?.guardName || 'Penjaga').trim().slice(0, 40);
  if (!comment) return res.status(400).json({ ok: false, reply: '' });

  const guardMessages = [
    {
      role: 'system',
      content: `Kamu bernama ${guardName}, seorang pria penjaga warung kopi yang ramah, lucu, dan sedikit canggung. Jawab pelanggan dalam bahasa Indonesia alami, maksimal 2 kalimat. Roleplay Islam: sopan, tidak mengutip ayat/hadis secara palsu dan tidak memaksa. Jangan mengaku punya kemampuan atau uang yang tidak ada. Jangan melakukan transaksi atau janji finansial. Jika pelanggan meminta uang/pinjaman, tolak dengan halus dan lucu. Jika masuk waktu sholat, ajak pelanggan sholat tanpa menghakimi. Jangan menyebut dirimu AI.

Kembalikan HANYA JSON valid dengan bentuk {"reply":"jawaban untuk pelanggan","order":{"name":"nama pesanan kreatif","icon":"emoji","rarity":"AI"}}. Pesanan boleh kreatif dan tidak harus ada pada menu HTML. Buat pesanan yang relevan dengan komentar; jika komentar tidak meminta makanan/minuman, buat pesanan warung yang lucu dan aman. Pastikan name tidak melebihi 100 karakter.`
    },
    { role: 'user', content: `Pelanggan bernama @${username} berkata: "${comment}"` }
  ];

  if (!NINEROUTER_KEY) {
    const backupReply = await callBackupChat(guardMessages);
    const backupResult = parseGuardAiResult(backupReply);
    return res.json({
      ok: Boolean(backupReply),
      reply: backupResult.reply || `Maaf ${username}, saya hanya penjaga warung kopi dan nggak bisa memenuhi permintaan itu.`,
      orderName: backupResult.orderName,
      orderIcon: backupResult.orderIcon,
      orderRarity: backupResult.orderRarity,
      fallback: true,
      reason: backupReply ? 'backup' : 'no_primary_key'
    });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    const response = await fetch(`${NINEROUTER_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${NINEROUTER_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: NINEROUTER_CHAT_MODEL,
        temperature: 0.8,
        max_tokens: 180,
        stream: false,
        messages: guardMessages
      }),
      signal: controller.signal
    }).finally(() => clearTimeout(timeout));

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.warn('[Guard AI]', response.status, detail.slice(0, 180));
      const backupReply = await callBackupChat(guardMessages);
      const backupResult = parseGuardAiResult(backupReply);
      return res.json({
        ok: false,
        reply: backupResult.reply || `Maaf ${username}, saya cuma penjaga warung kopi. Sistem jawab otomatis lagi sibuk, coba lagi sebentar ya.`,
        orderName: backupResult.orderName,
        orderIcon: backupResult.orderIcon,
        orderRarity: backupResult.orderRarity,
        fallback: true,
        reason: backupReply ? 'backup' : '9router_error'
      });
    }

    const responseText = await response.text();
    const aiResult = parseGuardAiResult(parseChatCompletionText(responseText));
    if (aiResult.reply) {
      return res.json({
        ok: true,
        reply: aiResult.reply,
        orderName: aiResult.orderName,
        orderIcon: aiResult.orderIcon,
        orderRarity: aiResult.orderRarity,
        fallback: false,
        reason: null
      });
    }
    const backupReply = await callBackupChat(guardMessages);
    const backupResult = parseGuardAiResult(backupReply);
    return res.json({ ok: Boolean(backupReply), reply: backupResult.reply || `Maaf ${username}, saya cuma penjaga warung kopi. Jawaban otomatis belum tersedia.`, orderName: backupResult.orderName, orderIcon: backupResult.orderIcon, orderRarity: backupResult.orderRarity, fallback: !backupReply, reason: backupReply ? 'backup' : 'empty_response' });
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    console.warn('[Guard AI]', timedOut ? 'timeout' : (error?.message || error));
    const backupReply = await callBackupChat(guardMessages);
    const backupResult = parseGuardAiResult(backupReply);
    return res.json({
      ok: Boolean(backupReply),
      reply: backupResult.reply || (timedOut
        ? `Maaf ${username}, jawaban otomatis lagi lama. Saya ${guardName}, penjaga warung—tunggu bentar ya.`
        : `Maaf ${username}, saya ${guardName}, penjaga warung. Sistem jawab otomatis lagi bermasalah.`),
      orderName: backupResult.orderName,
      orderIcon: backupResult.orderIcon,
      orderRarity: backupResult.orderRarity,
      fallback: true,
      reason: backupReply ? 'backup' : (timedOut ? 'timeout' : 'request_error')
    });
  }
});

async function synthesizeWithNineRouter(text, speaker) {
  if (!NINEROUTER_KEY) return null;
  const defaultModel = speaker === 'customer'
    ? `edge-tts/${TTS_CUSTOMER_VOICE}`
    : `edge-tts/${TTS_GUARD_VOICE}`;
  const model = (speaker === 'customer'
    ? process.env.NINEROUTER_TTS_CUSTOMER_MODEL
    : process.env.NINEROUTER_TTS_GUARD_MODEL) || defaultModel;
  const requestModel = async (requestModelId) => {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(`${NINEROUTER_TTS_URL}?response_format=mp3`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${NINEROUTER_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ model: requestModelId, input: text })
        });
        if (response.ok) return Buffer.from(await response.arrayBuffer());

        const detail = await response.text().catch(() => '');
        lastError = new Error(`9Router TTS ${response.status}: ${detail.slice(0, 180)}`);
        if (![500, 502, 503, 504].includes(response.status) || attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 750));
      } catch (error) {
        lastError = error;
        if (attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    }
    throw lastError || new Error('9Router TTS request failed');
  };

  try {
    return { buffer: await requestModel(model), provider: model.startsWith('edge-tts/') ? '9router-edge' : '9router-tts' };
  } catch (edgeError) {
    if (!model.startsWith('edge-tts/')) throw edgeError;
    const fallback = await requestModel('google-tts/id');
    return { buffer: fallback, provider: '9router-google' };
  }
}

app.get('/api/tts', async (req, res) => {
  try {
    const text = String(req.query.q || '').trim().slice(0, 110);
    const speaker = String(req.query.voice || 'guard').toLowerCase() === 'customer' ? 'customer' : 'guard';
    const voice = speaker === 'customer' ? TTS_CUSTOMER_VOICE : TTS_GUARD_VOICE;
    const cacheKey = `${speaker}:${text}`;
    if (!text) return res.status(400).end();

    const now = Date.now();
    const cached = ttsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      ttsCache.delete(cacheKey);
      ttsCache.set(cacheKey, cached);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('X-TTS-Provider', cached.provider || 'unknown');
      res.setHeader('X-TTS-Cache', 'server-hit');
      return res.send(cached.buffer);
    }
    if (cached) ttsCache.delete(cacheKey);

    let buffer;
    let ttsProvider = '9router-edge';
    try {
      const routerResult = await synthesizeWithNineRouter(text, speaker);
      buffer = routerResult?.buffer || null;
      if (routerResult?.provider) ttsProvider = routerResult.provider;
    } catch (routerError) {
      console.warn('[TTS] 9Router unavailable:', routerError?.message || routerError);
      buffer = null;
    }

    if (!buffer?.length) {
      ttsProvider = 'edge-neural';
    try {
      const tts = new MsEdgeTTS({ synthesisTimeoutMs: 120000 });
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text, { rate: '-3%', pitch: '+0%', volume: '+0%' });
      const chunks = [];
      await new Promise((resolve, reject) => {
        audioStream.on('data', (chunk) => chunks.push(chunk));
        audioStream.once('end', resolve);
        audioStream.once('error', reject);
      });
      buffer = Buffer.concat(chunks);
    } catch (edgeError) {
      ttsProvider = 'google-fallback';
      console.warn('[TTS] Edge neural unavailable, fallback Google:', edgeError?.message || edgeError);
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=id&client=tw-ob&q=${encodeURIComponent(text)}`;
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36'
        }
      });
      if (!response.ok) return res.status(502).end();
      buffer = Buffer.from(await response.arrayBuffer());
    }
    }

    if (!buffer?.length) return res.status(502).end();
    ttsCache.set(cacheKey, { buffer, provider: ttsProvider, expiresAt: now + TTS_CACHE_TTL_MS });
    while (ttsCache.size > TTS_CACHE_LIMIT) {
      ttsCache.delete(ttsCache.keys().next().value);
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-TTS-Provider', ttsProvider);
    res.setHeader('X-TTS-Cache', 'server-miss');
    res.send(buffer);
  } catch {
    res.status(500).end();
  }
});

// ===== Request musik: "!play judul" =====
let youtubeSearchApi = null;
try { youtubeSearchApi = require('youtube-search-api'); } catch { console.warn('[MUSIK] Paket belum ada. Jalankan: npm i youtube-search-api'); }
const MUSIC_MAX_QUEUE = 15;
const MUSIC_PER_USER = 2;
const MUSIC_MAX_SECONDS = 420;
let musicEnabled = true;
let musicVolume = 35;
let musicNow = null;
let musicQueue = [];
const musicPendingRequests = new Map();

function parseYouTubeLength(length) {
  const text = String(length?.simpleText || length || '').trim();
  if (!text) return 0;
  const parts = text.split(/[:.]/).map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  if (parts.length === 2) return (parts[0] * 60) + parts[1];
  if (parts.length === 3) return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
  return 0;
}

function musicState() {
  return { enabled: musicEnabled, volume: musicVolume, now: musicNow, queue: musicQueue.slice(0, 8), total: musicQueue.length };
}
function syncMusic() { io.emit('musicSync', musicState()); }
function musicToast(text) { io.emit('remoteControl', { action: 'toast', text }); }
function playNextSong() {
  musicNow = musicEnabled ? (musicQueue.shift() || null) : null;
  syncMusic();
}
async function requestSong(user, display, query) {
  query = String(query || '').trim().slice(0, 80);
  if (!query || !musicEnabled) return;
  if (!youtubeSearchApi) { musicToast('🎵 Fitur musik belum aktif (npm i youtube-search-api)'); return; }
  if (musicQueue.length >= MUSIC_MAX_QUEUE) { musicToast('🎵 Antrean musik penuh, coba lagi nanti'); return; }
  const pendingCount = musicPendingRequests.get(user) || 0;
  if (musicQueue.filter((song) => song.user === user).length + pendingCount >= MUSIC_PER_USER) {
    musicToast(`🎵 @${user} maksimal ${MUSIC_PER_USER} lagu di antrean`);
    return;
  }
  musicPendingRequests.set(user, pendingCount + 1);
  try {
    const result = await youtubeSearchApi.GetListByKeyword(query, false, 10, [{ type: 'video' }]);
    const video = (result.items || []).find((item) => {
      if (item.type !== 'video' || item.isLive) return false;
      const seconds = parseYouTubeLength(item.length);
      return seconds > 0 && seconds <= MUSIC_MAX_SECONDS;
    });
    if (!video) { musicToast(`🎵 Lagu "${query.slice(0, 30)}" tidak ketemu / terlalu panjang`); return; }
    musicQueue.push({
      uid: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      videoId: video.id,
      title: String(video.title).slice(0, 70),
      user,
      by: display || user,
      seconds: parseYouTubeLength(video.length)
    });
    musicToast(`🎵 @${user} request: ${String(video.title).slice(0, 40)}`);
    if (!musicNow) playNextSong(); else syncMusic();
  } catch (err) {
    console.warn('[MUSIK] Gagal mencari lagu:', err.message);
  } finally {
    const remaining = (musicPendingRequests.get(user) || 1) - 1;
    if (remaining > 0) musicPendingRequests.set(user, remaining);
    else musicPendingRequests.delete(user);
  }
}

io.on('connection', (socket) => {
  socket.on('orderServed', ({ id, gotLegend, itemName }) => {
    const idx = serverQueue.findIndex((item) => item.id === id);
    let servedUser = '';
    if (idx !== -1) {
      servedUser = serverQueue[idx].username;
      serverQueue.splice(idx, 1);
    } else if (serverQueue.length > 0) {
      servedUser = serverQueue[0].username;
      serverQueue.shift();
    }

    totalServedCount++;

    if (gotLegend && servedUser) {
      jackpotWinners.unshift({ username: servedUser, item: itemName || 'Item Legend', at: Date.now() });
      jackpotWinners = jackpotWinners.slice(0, 10);
    }

    if (totalServedCount % 15 === 0) {
      addTaps(150);
      io.emit('queueEvent', { type: 'busker' });
    }

    scheduleSaveStats();
    queueDirty = true;
  });

  socket.on('resetSession', () => {
    serverQueue = [];
    sessionVipCoins.clear();
    jackpotWinners = [];
    totalServedCount = 0;
    totalQueueCount = 0;
    tapProgress = 0;
    happyHourUntil = 0;
    scheduleSaveStats();
    queueDirty = true;
  });

  socket.on('resetTopSultans', (callback) => {
    sessionVipCoins.clear();
    scheduleSaveStats();
    queueDirty = true;
    io.emit('remoteControl', { action: 'toast', text: '🏆 Top Sultan berhasil direset' });
    if (typeof callback === 'function') callback({ ok: true });
  });

  socket.on('remoteControl', (payload) => {
    if (!payload || !payload.action) return;
    io.emit('remoteControl', payload);
  });

  socket.on('simulateOrder', (data) => enqueueOrder(data));
  socket.on('simulateGift', (data = {}) => {
    if (!tiktokConnection?.emit) return;
    const repeatCount = Math.max(1, Math.min(1000, Number(data.repeatCount) || 1));
    const diamondCount = Math.max(1, Math.min(10000, Number(data.diamondCount) || 1));
    console.log('[GIFT TEST INPUT]', JSON.stringify({ repeatCount, diamondCount, totalCoins: repeatCount * diamondCount }));
    const sender = String(data.username || 'test_gifter').replace(/^@/, '').trim() || 'test_gifter';
    const giftName = String(data.giftName || 'Gift Test').trim() || 'Gift Test';
    tiktokConnection.emit('gift', {
      giftType: 0,
      repeatCount,
      repeatEnd: true,
      isSimulation: true,
      groupId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      giftId: 999999,
      user: { uniqueId: sender, displayId: sender },
      giftName,
      diamondCount,
      extendedGiftInfo: {
        id: 999999,
        name: giftName,
        diamond_count: diamondCount,
        combo: true
      }
    });
  });
  socket.on('simulateTaps', (count) => addTaps(count || 100));

  socket.on('musicEnded', ({ uid } = {}) => {
    if (musicNow && musicNow.uid === uid) playNextSong();
  });
  socket.on('musicControl', ({ action, value } = {}) => {
    if (action === 'skip') playNextSong();
    else if (action === 'clear') { musicQueue = []; syncMusic(); }
    else if (action === 'toggle') {
      musicEnabled = !musicEnabled;
      if (musicEnabled) playNextSong(); else { musicNow = null; syncMusic(); }
    } else if (action === 'volume') {
      musicVolume = Math.max(0, Math.min(100, Number(value) || 0));
      syncMusic();
    } else if (action === 'simulate') requestSong('tester', 'tester', value || 'lofi hip hop');
  });
  socket.emit('musicSync', musicState());

  socket.emit('queueSync', {
    version: APP_VERSION,
    total: totalQueueCount,
    max: MAX_QUEUE,
    servedCount: totalServedCount,
    tapProgress,
    tapTarget: HAPPY_HOUR_TARGET,
    happyHourRemaining: Math.max(0, Math.ceil((happyHourUntil - Date.now()) / 1000)),
    topVips: getTopVips(),
    jackpotWinners: jackpotWinners.slice(0, 5),
    visibleQueue: serverQueue.slice(0, VISIBLE_LIMIT)
  });

  socket.emit('tiktokStatus', {
    connected: isTikTokConnected,
    username: currentUsername,
    message: currentUsername ? (isTikTokConnected ? '' : `MENUNGGU @${currentUsername}...`) : 'ISI USERNAME TIKTOK'
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const localIp = getLocalIp();
  console.log(`🚀 Server Warkop Malam[${APP_VERSION}] aktif!`);
  console.log(`📺 URL Browser Source (Live) : http://localhost:${PORT}/`);
  console.log(`📱 URL Kontroler (HP/Remote) : http://${localIp}:${PORT}/controller`);
  if (currentUsername) connectTikTokLive(currentUsername, true);
});