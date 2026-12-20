const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { LiveChat } = require('youtube-chat');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
let youtubeSearchApi = null;
try { youtubeSearchApi = require('youtube-search-api'); } catch { console.warn('[MUSIK] Paket youtube-search-api belum tersedia'); }

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static('public'));
app.use(express.json());

// ====== KONFIGURASI ======
// Isi SALAH SATU: liveId (dari URL youtube.com/watch?v=XXXX atau shorts/XXXX)
// ATAU handle channel (misal '@NoxisStudio')
const YOUTUBE_LIVE_ID = process.env.YOUTUBE_LIVE_ID || 'GANTI_DENGAN_VIDEO_ID_LIVE_KAMU';
const ROUTER_URL = process.env.ROUTER_URL || 'http://127.0.0.1:20128/v1/chat/completions';
const ROUTER_MODEL = process.env.ROUTER_MODEL || 'Roblox';
const TTS_VOICE = 'id-ID-ArdiNeural';
// =========================

// Endpoint proxy ke 9router
app.post('/api/ai', async (req, res) => {
  try {
    const response = await fetch(ROUTER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ROUTER_MODEL,
        max_tokens: 80,
        messages: req.body.messages
      })
    });
    const data = await response.json();
    res.json({ reply: data.choices?.[0]?.message?.content?.trim() || null });
  } catch (err) {
    console.warn('9router error:', err.message);
    res.json({ reply: null });
  }
});

// Endpoint Audio TTS Natural (Edge-TTS -> Buffer MP3)
app.post('/api/tts', async (req, res) => {
  const text = (req.body.text || '').trim();
  if (!text) return res.status(400).end();

  try {
    const tts = new MsEdgeTTS();
    await tts.setMetadata(TTS_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);

    const chunks = [];
    audioStream.on('data', (chunk) => chunks.push(chunk));
    audioStream.on('end', () => {
      const audioBuffer = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', audioBuffer.length);
      res.send(audioBuffer);
    });
    audioStream.on('error', (err) => {
      console.error('TTS stream error:', err.message);
      if (!res.headersSent) res.status(500).end();
    });
  } catch (err) {
    console.error('TTS error:', err.message);
    res.status(500).end();
  }
});

// Helper: konversi nominal Super Chat ke skala "koin" agar cocok dengan logika gacha & prioritas
function parseSuperChatToCoins(superchat) {
  if (!superchat || !superchat.amount) return 10;
  // Contoh: "Rp20.000", "$5.00", "IDR 10,000"
  const digits = superchat.amount.replace(/[^\d]/g, '');
  const val = parseInt(digits, 10) || 1000;
  // Jika Rupiah (biasanya >= 1000), konversi: Rp1.000 ≈ 1 koin (Rp10.000 = 10 koin, Rp100.000 = 100 koin)
  if (/Rp|IDR/i.test(superchat.amount)) {
    return Math.max(1, Math.round(val / 1000));
  }
  // Jika USD/mata uang lain, anggap $1 ≈ 15 koin
  return Math.max(5, Math.round((val / 100) * 15));
}

// ===== Request musik: "!play judul" =====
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

function syncMusic() {
  io.emit('musicSync', musicState());
}

function playNextSong() {
  musicNow = musicEnabled ? (musicQueue.shift() || null) : null;
  syncMusic();
}

function musicToast(text) {
  io.emit('remoteControl', { action: 'toast', text });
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
    if (!musicNow) playNextSong();
    else syncMusic();
  } catch (err) {
    console.warn('[MUSIK] Gagal mencari lagu:', err.message);
  } finally {
    const remaining = (musicPendingRequests.get(user) || 1) - 1;
    if (remaining > 0) musicPendingRequests.set(user, remaining);
    else musicPendingRequests.delete(user);
  }
}

io.on('connection', (socket) => {
  socket.on('musicEnded', ({ uid } = {}) => {
    if (musicNow && musicNow.uid === uid) playNextSong();
  });
  socket.on('musicControl', ({ action, value } = {}) => {
    if (action === 'skip') playNextSong();
    else if (action === 'clear') { musicQueue = []; syncMusic(); }
    else if (action === 'toggle') {
      musicEnabled = !musicEnabled;
      if (musicEnabled) playNextSong();
      else { musicNow = null; syncMusic(); }
    } else if (action === 'volume') {
      musicVolume = Math.max(0, Math.min(100, Number(value) || 0));
      syncMusic();
    } else if (action === 'simulate') requestSong('tester', 'tester', value || 'lofi hip hop');
  });
  socket.emit('musicSync', musicState());
});

// Koneksi ke YouTube Live Chat
if (!YOUTUBE_LIVE_ID || YOUTUBE_LIVE_ID.startsWith('GANTI_DENGAN')) {
  console.error('YOUTUBE_LIVE_ID belum dikonfigurasi. Jalankan dengan YOUTUBE_LIVE_ID=<video-id> npm run start:youtube');
  process.exitCode = 1;
} else {
const liveChat = new LiveChat({ liveId: YOUTUBE_LIVE_ID });

liveChat.on('start', (liveId) => {
  console.log(`✅ Terhubung ke YouTube Live Chat (Video ID: ${liveId})`);
});

liveChat.on('end', (reason) => {
  console.log(`⚠️ YouTube Live berakhir: ${reason}`);
});

liveChat.on('error', (err) => {
  console.error('❌ YouTube Chat error:', err.message);
});

liveChat.on('chat', (chatItem) => {
  const username = (chatItem.author?.name || 'Tamu').replace(/\s+/g, '');
  const messageText = chatItem.message
    .map(m => m.text || m.emojiText || '')
    .join('')
    .trim();

  const songMatch = String(messageText).trim().match(/^!(?:play|lagu|req)\s+(.{1,80})/i);
  if (songMatch) {
    requestSong(username, username, songMatch[1]);
    return;
  }

  // 1. Jika SUPER CHAT / SUPER STICKER (dianggap Gift VIP!)
  if (chatItem.superchat) {
    const coins = parseSuperChatToCoins(chatItem.superchat);
    const giftLabel = `Super Chat ${chatItem.superchat.amount}`;
    console.log(`[SUPER CHAT VIP] @${username} (${giftLabel} ≈ ${coins} koin): ${messageText}`);

    io.emit('order', {
      username,
      comment: messageText || `Kirim ${giftLabel}!`,
      giftName: giftLabel,
      isVip: true,
      giftValue: coins
    });

    if (coins >= 100) {
      io.emit('hype', { username, giftName: giftLabel });
    }
    return;
  }

  // 2. Jika KOMEN BIASA
  if (!messageText) return;
  console.log(`[KOMEN] @${username}: ${messageText}`);
  io.emit('order', { username, comment: messageText, isVip: false, giftValue: 0 });
});

liveChat.start().catch(err => console.error('❌ Gagal mulai YouTube Live Chat:', err.message));
}

const PORT = Number(process.env.PORT) || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server Warkop YouTube jalan di http://localhost:${PORT}${YOUTUBE_LIVE_ID.startsWith('GANTI_DENGAN') ? ' (YouTube Live Chat belum dikonfigurasi)' : ''}`);
});