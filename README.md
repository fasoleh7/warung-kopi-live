# Warkop Live

Aplikasi stage interaktif untuk live streaming yang menampilkan antrean pesanan, hadiah VIP, statistik, kontrol operator, dan respons suara. Proyek ini memiliki server utama untuk TikTok Live serta server terpisah untuk YouTube Live Chat.

## Persyaratan

- Node.js 18 atau lebih baru (menggunakan fetch bawaan Node.js)
- Dependensi npm proyek
- Akun/koneksi live yang sesuai untuk integrasi TikTok atau YouTube

## Instalasi

```powershell
npm install
```

## Menjalankan

Server utama TikTok:

```powershell
npm start
```

Server YouTube:

```powershell
$env:YOUTUBE_LIVE_ID="<video-id-live>"
npm run start:youtube
```

Secara bawaan aplikasi tersedia di `http://localhost:3000`. Stage utama ada di `/`, kontrol operator di `/controller` (atau `/kontrol`), dan pemeriksaan kesehatan server di `/api/health`.

Untuk memilih target TikTok dari UI, isikan username tanpa `@` pada panel target atau panggil `POST /api/target` dengan body JSON `{ "username": "nama_pengguna" }`.

## Konfigurasi

Nilai dapat diset melalui environment atau file `9router.env`/`.env`. Jangan simpan kredensial nyata dalam file yang akan dibagikan atau dikomit.

Variabel penting:

- `PORT`: port HTTP (bawaan `3000`)
- `TIKTOK_USERNAME`: target TikTok bawaan
- `YOUTUBE_LIVE_ID`: ID video/live YouTube untuk server YouTube
- `NINEROUTER_URL`, `NINEROUTER_KEY`, `NINEROUTER_CHAT_MODEL`: layanan chat kompatibel OpenAI
- `NINEROUTER_TTS_URL`, `NINEROUTER_TTS_GUARD_MODEL`, `NINEROUTER_TTS_CUSTOMER_MODEL`: layanan TTS
- `BACKUP_CHAT_URL`, `BACKUP_CHAT_KEY`, `BACKUP_CHAT_MODEL`: layanan chat cadangan opsional

Jika `NINEROUTER_KEY` kosong, server akan mencoba fallback chat cadangan atau respons lokal. TTS dapat jatuh kembali ke Edge neural dan Google TTS.

## Alur kerja inti

1. Jalankan server utama.
2. Buka `/controller`, lalu set target live TikTok.
3. Komentar, hadiah, dan member live diproses menjadi antrean pesanan.
4. Stage `/` menampilkan antrean aktif, VIP, hadiah, dan animasi; kontrol dapat melayani pesanan, reset sesi, atau mensimulasikan event.
5. `/api/guard-reply` meminta AI membuat respons penjaga sekaligus pesanan kreatif dalam format terstruktur. Pesanan AI dipakai sebagai pesanan aktif dan tidak dibatasi daftar pesanan HTML; daftar lokal tetap menjadi fallback jika AI tidak menghasilkan pesanan.
6. Audio sintetis tersedia melalui `/api/tts`.
7. Periksa integritas proses melalui `/api/health`.

Untuk observasi/stream capture, UI mendukung mode OBS melalui parameter atau kontrol yang tersedia pada halaman stage.
Mode OBS membatasi rasio piksel internal agar sumber browser stabil dan hemat daya. Tampilan langsung di HP dibatasi 1,25x agar stabil pada GPU mobile menengah.
Tambahkan `?quality=low` pada URL stage untuk rasio piksel maksimum 1,1x; antialias pada mobile dinonaktifkan untuk mengurangi beban GPU.
Tekstur papan dan label karakter menggunakan kanvas resolusi tinggi agar teks tidak pecah atau blur pada layar mobile.

## Pemeriksaan

```powershell
npm run check
npm test
npm start
```

`npm test` menjalankan pemeriksaan sintaks kedua entry-point server. Belum ada suite unit/integration otomatis; pengujian perilaku memerlukan koneksi live atau mock event.

## Struktur proyek

- `server.js`: entry-point utama TikTok Live, API, Socket.IO, antrean, TTS, dan penyimpanan statistik.
- `server-youtube.js`: entry-point YouTube Live Chat terpisah.
- `public/index.html`: stage tampilan utama.
- `public/controller.html`: panel kontrol operator.
- `public/three.min.js`: dependensi visual lokal.
- `stats.json`: statistik persisten ringan.
