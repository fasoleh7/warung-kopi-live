const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { LiveChat } = require('youtube-chat');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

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