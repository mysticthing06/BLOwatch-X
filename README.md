# BLOwatch — Akıllı Kamera Takip ve Kayıt Sistemi

BLOwatch; **Windows (.exe)**, **macOS (.dmg)**, **Android (.apk)** ve **iOS** için tek kod tabanıyla hazırlanmış modern kamera takip ve kayıt paketidir.

## Neden MediaMTX + FFmpeg Köprüsü?
Tarayıcılar güvenlik nedeniyle `rtsp://` akışlarını doğrudan oynatamaz. Bu projede:
- **MediaMTX**: RTSP kameralarınızı düşük gecikmeli **WebRTC / HLS** yayınına çevirir (masaüstü ve mobil cihazlarda canlı izleme için).
- **Node.js + FFmpeg (`server/bridge.js`)**: Seçtiğiniz çözünürlük, FPS, süre ve klasöre gerçek **MP4** kayıt alır.
- **Electron (`electron/main.js`)**: Masaüstünde arayüzü ve köprüyü tek tıkla başlatır.
- **Capacitor (`capacitor.config.json`)**: Aynı arayüzü Android APK ve iOS uygulamasına paketler.

## Klasör Yapısı
- `web/index.html` — BLOwatch arayüzü (mobil ve masaüstü tam uyumlu)
- `assets/icon.png` — Uygulama ikonu (512x512 PNG)
- `server/bridge.js` — FFmpeg MP4 kayıt ve MediaMTX senkronizasyon köprüsü
- `server/mediamtx.yml` — MediaMTX başlangıç ayarı
- `electron/` — Windows `.exe` ve macOS `.dmg` başlatıcısı
- `.github/workflows/build-all.yml` — GitHub Actions otomatik derleme dosyası

## Hızlı Başlangıç (Bilgisayarda Çalıştırma)
1. Bilgisayarınızda **Node.js (v20+)**, **FFmpeg** ve **MediaMTX** kurulu olsun.
2. Proje klasöründe terminal açıp çalıştırın:
   ```bash
   npm install
   npm start
   ```
3. Canlı RTSP izleme için ayrı bir terminalde:
   ```bash
   mediamtx server/mediamtx.yml
   ```
   (Windows `.exe` kullanırken kayıtlar varsayılan olarak `Videolar/BLOwatch` klasörüne alınır.)

## GitHub'da EXE / DMG / APK / iOS Üretme
1. Bu klasördeki tüm dosyaları yeni bir GitHub deposuna yükleyin (**dikkat**: şifrelerinizi `mediamtx.yml` veya repoya eklemeyin).
2. GitHub'da **Actions** sekmesini açın.
3. **Build BLOwatch (Win / Mac / Android / iOS)** iş akışı otomatik çalışır ve tamamlandığında:
   - `BLOwatch-Windows-EXE` (`.exe`)
   - `BLOwatch-macOS-DMG` (`.dmg`)
   - `BLOwatch-Android-APK` (`.apk`)
   çıktılarını **Artifacts** bölümünden indirebilirsiniz.
   *(iOS için imzalı `.ipa` çıktısı almak için Xcode ve Apple Developer hesabı gerekir.)*
