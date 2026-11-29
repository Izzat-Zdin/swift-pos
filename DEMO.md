# Panduan rakaman demo (video 15 minit)

Semua arahan dijalankan dalam folder `swift-pos`, guna PowerShell atau terminal VS Code.
Perlu **Node.js 20+** dan **Git** sahaja. Tak perlu `npm install`.

- Production: http://localhost:4000 (badge hijau **PRODUCTION**)
- Staging: http://localhost:4001 (badge oren **STAGING**)

---

## 0. Sebelum rakam

```
node deploy/pipeline.js status
```

Kalau kedua-dua environment `healthy, v1.0.0`, terus rakam. Kalau `not running` (contohnya lepas restart laptop):

```
node deploy/pipeline.js start
```

Nak mula dari kosong (buang semua jualan dan release lama):

```
node deploy/pipeline.js stop
Remove-Item -Recurse -Force .deploy
node deploy/pipeline.js release --approve
```

Buka **dua tab browser**: production (4000) dan staging (4001).

---

## Cadangan pembahagian video (ikut presenter)

| Masa | Siapa | Isi |
|---|---|---|
| 0:00–3:00 | Zal Hazmi | Slide Section 1: trend, kenapa pilih 3 modul |
| 3:00–7:00 | Izzat | **Demo A**: sistem inovatif (checkout, promo, offline, stok, return) |
| 7:00–11:30 | Aqil Mustaqiim | **Demo B + C**: pipeline deployment, test sekat kod rosak |
| 11:30–15:00 | Aqil Danish | **Demo D + E**: health check gagal → auto-rollback, rollback manual, penutup |

---

## Demo A: Sistem inovatif (Section 2)

Guna tab **production** (localhost:4000), terminal **Mid Valley Megamall**.

1. **Promotion engine**: tekan *Structured Tote* + *Mini Crossbody*. Dua-dua dapat "Buy 2 Bags, 20% off" secara automatik.
2. Tambah *Bifold Wallet*, taip nombor member `012-3456789`, tekan Tab. Wallet dapat "Member Exclusive 10%". Beg kekal 20% (diskaun tak bertindih).
3. Tekan **Undo last scan** untuk tunjuk one-tap undo. Scan balik, pilih *DuitNow QR*, tekan **Pay**, dan tunjuk receipt.
4. **Promotion builder** (tab *Promotions*): buat rule baru, contoh "Raya Sale 15% off Shoes" (Applies to: Category Shoes, 15). Tekan **Publish**. Balik ke Checkout, scan kasut: promo baru terus jalan, tanpa developer.
5. **Offline + omnichannel stock**:
   - Tukar terminal ke **Dataran Pahlawan Melaka**. Tab *Omnichannel Stock*: *Leather Loafer Black 39* di MLK tinggal **1**.
   - Tekan **Simulate offline**. Scan `SH-LOAF-BLK-39`, **Pay**. Receipt tunjuk "Saved on this terminal".
   - Buka tab baru (terminal kedua, localhost:4000), terminal MLK, jual item sama secara online.
   - Tab pertama: **Go back online**. Jualan offline sync sendiri.
   - Tab *Omnichannel Stock*: MLK jadi **−1 (negative)** dan alert merah keluar. Terangkan: stok disimpan sebagai *movement* (−1, −1), bukan ditimpa, jadi oversell dikesan, tak hilang (Section 2.4).
6. **Return wizard** (tab *Returns & Exchange*, terminal Mid Valley): pilih receipt tadi, pilih Tote, reason "Wrong size", tukar dengan Crossbody. Refund ikut **harga promo yang dibayar**, bukan harga asal.

---

## Demo B: Release versi baru (Section 3)

Biarkan tab production terbuka di sebelah. Badge versi akan bertukar sendiri.

1. Buat perubahan kecil. Contoh dalam `package.json`:
   - `"version": "1.0.0"` → `"1.1.0"`
   - `"releaseNotes"` → `"Raya campaign update"`
2. Commit:
   ```
   git commit -am "v1.1.0: Raya campaign update"
   ```
3. Jalankan pipeline **tanpa** `--approve` supaya dia tanya kelulusan:
   ```
   node deploy/pipeline.js release
   ```
4. Terangkan setiap stage semasa ia jalan:
   - [1] Source control
   - [2] Build
   - [3] Automated checks (14 test)
   - [4] Staging + health check + smoke test
   - [5] **Approval**: buka localhost:4001, tunjuk staging dah v1.1.0, kemudian taip `y`
   - [6] Production
5. Tunjuk tab production: badge jadi **v1.1.0** dan keluar toast "now running v1.1.0". Kalau sempat buat jualan semasa production restart, ia masuk queue dan sync sendiri.

## Demo C: Kod rosak disekat oleh test (Section 3.5)

1. Dalam `src/core.js`, cari baris `l.gross * rule.reward.value / 100` dan tukar `100` jadi `10`. Ini bug pengiraan diskaun.
2. Tukar version ke `1.2.0`, kemudian commit:
   ```
   git commit -am "v1.2.0: pricing change"
   node deploy/pipeline.js release
   ```
3. Stage [3] keluar ✖ pada test promotion → **PIPELINE STOPPED. Nothing was deployed.** Production masih v1.1.0.
4. Betulkan semula:
   ```
   git revert --no-edit HEAD
   ```

---

## Demo D: Health check gagal → auto-rollback (Section 3.9 / 4.1)

Ini kes yang test tak dapat tangkap: versi baru perlukan data yang **data lama di staging tak ada** (lupa data migration).

1. `src/seed.js`: dalam `return { ... }`, tukar `transfers: []` jadi:
   ```js
   transfers: [],
   settings: { currency: 'MYR' }
   ```
2. `src/server.js`: betul-betul selepas baris `if (!db) { db = seed.create(); saveDb(db); }`, tambah:
   ```js
   const CURRENCY = db.settings.currency;
   ```
3. Tukar version ke `1.2.0`, kemudian:
   ```
   git commit -am "v1.2.0: store currency setting"
   node deploy/pipeline.js release
   ```
4. Keputusan:
   - Test lulus (database test baru).
   - Di staging: **Health check failed**, dengan punca `TypeError ... 'currency'` dari log.
   - **AUTOMATIC ROLLBACK** staging ke v1.1.0. **Production was not touched.**
5. Betulkan dengan data migration. Dalam `src/server.js`, tukar baris tadi jadi:
   ```js
   if (!db.settings) { db.settings = { currency: 'MYR' }; saveDb(db); } // data migration
   const CURRENCY = db.settings.currency;
   ```
   Tukar version ke `1.2.1`, commit, dan `release` semula. Kali ni lulus sampai production.

## Demo E: Rollback manual production (Section 3.9 / 4.2)

Senario: "Kedai laporkan masalah selepas release." Release lead putuskan untuk rollback:

```
node deploy/pipeline.js rollback production
node deploy/pipeline.js status
node deploy/pipeline.js history
```

- Production kembali ke versi sebelum dalam beberapa saat. Health check dan test sale sahkan ia OK.
- Data jualan **kekal**: tunjuk tab *Sales Log*.
- `history` tunjuk log setiap deploy, kegagalan dan rollback (audit trail).

---

## Peta ke report

| Demo | Report |
|---|---|
| Promotion engine, rule builder | 2.3 Flexible Promotion Engine |
| Stok movement, transfer, alert | 2.3 Omnichannel Stock, 2.4 |
| Offline + sync | 2.4, 4.1 (internet loss) |
| Return wizard | Use case diagram, 3-step wizard |
| `config/staging.json`, `config/production.json` | 3.3 Configuration management |
| Stage 1–6 pipeline | 3.4 CI/CD, 3.10 |
| 14 test (unit + integration) | 3.5 Testing |
| Health check, smoke test, auto/manual rollback | 3.9, 4.2 |
| Data disimpan berasingan, kekal selepas rollback | 3.6, 4.5 |
| `history.log` | 4.3 audit logs |
| `.github/workflows/ci.yml`, `Dockerfile` | 1.3 CI/CD, containers |

---

## Bonus: versi cloud di Vercel

Link public (production): **https://swift-pos-kappa.vercel.app**

Vercel ada dua jenis deployment, dan ia padan dengan environment dalam report:

| Vercel | Dalam app | Arahan |
|---|---|---|
| Preview | STAGING (badge oren) | `vercel deploy` |
| Production | PRODUCTION (badge hijau) | `vercel deploy --prod` |

- Setiap deploy jalankan `npm test` dulu. Kalau test gagal, Vercel batalkan build.
- Rollback production ke deployment sebelum: `vercel rollback` (atau butang *Instant Rollback* di dashboard Vercel).
- Senarai semua deployment: `vercel ls`
- Link Preview dilindungi login Vercel. Buka masa dah login, atau guna `vercel curl <link>`.

**Had:** Vercel serverless tak ada database kekal dalam projek ni. Data jualan disimpan dalam `/tmp` dan akan **reset ke stok asal** bila function tak digunakan beberapa minit. Jadi demo pipeline penuh (test sekat kod rosak, health check, auto-rollback) tetap guna versi local di atas.
