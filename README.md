# devcheck — feature-in cihaza yükünü yoxlamaq

Feature hazır olandan sonra onu real cihazda (və ya emulatorda) ssenari üzrə işlədir və bir HTML
hesabat çıxarır: açılış vaxtı, main thread-də nə işləyir, kadrlar/jank, yaddaş, StrictMode və digər
logcat siqnalları, ekran görüntüləri. `develop` build-i ilə feature build-ini **əvvəl/sonra** müqayisə edir.

App koduna toxunmur: hər şey `adb`, `dumpsys`, `logcat` və Perfetto ilə toplanır. Lazım olan yalnız
Python 3.9+ və `adb`-dir — əlavə paket yükləmək tələb olunmur.

## Tez başlamaq

Bütün əmrlər `~/Desktop/StudioProjects/devcheck` qovluğundan işlədilir.

```bash
cd ~/Desktop/StudioProjects/devcheck
# 1. develop build-ini cihaza quraşdırın, baseline yığın
python3 devcheck.py run cold_start --label develop

# 2. feature build-ini quraşdırın, eyni ssenarini baseline ilə müqayisədə işlədin
python3 devcheck.py run cold_start --label ST-12345 \
    --baseline results/<tarix>-develop
```

Hesabat `results/<tarix>-<label>/report.html`-də yaranır və brauzerdə açılır.
O, tək faylda hər şeyi saxlayır (ekran görüntüləri daxil) — komandaya göndərmək olar.

Digər əmrlər:

```bash
python3 devcheck.py devices                      # qoşulu cihazlar
python3 devcheck.py list                         # saxlanmış run-lar
python3 devcheck.py report <run-dir> --baseline <run-dir>   # hesabatı yenidən qur
```

Əsas seçimlər (`run`):

| Seçim | Nə edir |
|---|---|
| `--package` | app id, default `iba.mobilbank.regression` |
| `--iterations N` / `--warmup N` | ölçmə və isinmə run-larının sayı |
| `--compile speed-profile\|verify\|speed\|reset` | əvvəlcə app-ı bu vəziyyətə kompilyasiya edir: `verify` ≈ yeni quraşdırma (profil yoxdur), `speed-profile` ≈ Play-dən quraşdırılıb bir müddət işlədilmiş app |
| `--no-trace` | Perfetto-lu əlavə run-ı keçir |
| `--non-interactive` | `pause` addımlarını keçir (CI üçün) |
| `--fail-on-budget` | limit aşılanda exit code 2 qaytarır |
| `--serial` | bir neçə cihaz qoşulubsa hansında |

## Nə ölçülür

| Bölmə | Mənbə | Qeyd |
|---|---|---|
| Açılış (TTID), launch/deeplink vaxtları | `am start -W` | hər ölçmə run-unda; median göstərilir |
| TTFD | logcat `Fully drawn` | app `reportFullyDrawn()` çağırırsa |
| Main thread timeline, `bindApplication`, uzun işlər, sinif/dex yükləmə, lock gözləmə, thread-lərin məşğulluğu | Perfetto (atrace) | **ayrıca bir run**-dan; trace yükü əlavə etdiyi üçün ölçmə run-larına daxil deyil. Trace faylını [ui.perfetto.dev](https://ui.perfetto.dev)-də açmaq olar |
| Janky %, p90/p99 kadr vaxtı, donmuş kadrlar, histogram | `dumpsys gfxinfo` | cold rejimdə proses başlayandan, warm rejimdə hər run-un əvvəlindən |
| Total PSS, Java/Native heap, Graphics | `dumpsys meminfo` | run-un sonunda |
| StrictMode (növ + bizim kod / SDK sətri üzrə qruplaşdırılır), Skipped frames, Davey!, monitor contention, ANR, crash | `logcat` | |

Limitlər (`warn`/`fail`) default olaraq Android vitals-a yaxındır (məs. soyuq açılış 2 s / 5 s).
ANR və crash median ilə yox, ən pis run ilə qiymətləndirilir: bir run-da belə crash olsa, nəticə FAIL-dir. Run-ın
sonunda app prosesi yoxdursa, nəticə PASS ola bilməz.

Baseline verilibsə, median 10%-dən çox (trace metrikalarında 25%) **və** səs-küy həddindən çox
pisləşəndə kart "pisləşmə" kimi işarələnir.

## Ssenari yazmaq

Ssenarilər `scenarios/*.json`-dadır. Adı ilə çağırmaq olar (`run cold_start`).
Yeni feature üçün `_template.json`-u kopyalayın.

```json
{
  "name": "Kart detalları",
  "mode": "warm",                 // cold: hər run-dan əvvəl proses öldürülür; warm: app açıq qalır
  "iterations": 5,
  "warmup": 1,
  "trace": true,
  "setup": [                      // bir dəfə, ölçmədən əvvəl (məs. login)
    { "action": "launch" },
    { "action": "pause", "message": "Login olun" }
  ],
  "steps": [                      // hər run-da təkrarlanır
    { "action": "deeplink", "uri": "https://example.com/app?deeplink=...&action=...", "label": "kart" },
    { "action": "wait_for", "text": "Kartlarım" },
    { "action": "screenshot", "name": "kartlar" },
    { "action": "scroll", "direction": "down", "repeat": 3 },
    { "action": "back" }
  ],
  "budgets": { "frames.jankyPct": { "warn": 8, "fail": 20 } }
}
```

Addımlar:

| action | Parametrlər |
|---|---|
| `launch` | launcher activity-ni açır və vaxtını ölçür |
| `deeplink` | `uri` — `am start -W` ilə açır və vaxtını ölçür. Regression üçün xarici format: `https://example.com/app?deeplink=<type>&action=<action>`; `myapp://` yalnız app daxilindədir |
| `intent` | `args` — `am start -W`-ə əlavə arqumentlər |
| `tap` | `at: [x, y]` — 0–1 arası dəyər ekranın payıdır, böyük dəyər piksel |
| `tap_text` | `text` / `desc` / `id`, `timeout_ms` — elementi ekranda tapıb basır (View və Compose) |
| `wait_for` | `text` / `desc` / `id` və ya `activity`, `timeout_ms` |
| `swipe` | `from`, `to`, `ms`, `repeat`, `pause_ms` |
| `scroll` | `direction: down\|up`, `repeat` |
| `text` | `value` — fokusdakı sahəyə yazır |
| `key` / `back` | `code` (məs. `ENTER`) |
| `wait` | `ms` |
| `screenshot` | `name` — ilk ölçmə run-unda çəkilir, hesabatda baseline ilə yanaşı göstərilir |
| `pause` | `message` — sizi gözləyir (login, OTP və s.). Şifrə və PIN-i ssenariyə yazmayın |
| `shell` | `cmd` — istənilən `adb shell` əmri |

Ölçülə bilən metrik açarları (`budgets` üçün): `startup.totalTime`, `startup.fullyDrawn`,
`trace.bindApplicationMs`, `trace.longestMainTaskMs`, `trace.longTaskCount`, `trace.classLoadingMs`,
`trace.lockContentionMs`, `trace.mainBusyMs`, `frames.jankyPct`, `frames.p90`, `frames.p99`,
`frames.frozenFrames`, `memory.totalPssKb`, `memory.javaHeapKb`, `memory.nativeHeapKb`,
`memory.graphicsKb`, `logcat.skipped`, `logcat.strictMode`, `logcat.contention`, `logcat.fatal`.

## Düzgün nəticə üçün

- **Eyni cihaz, eyni build tipi** ilə müqayisə edin. Debuggable build ART-da xeyli yavaşdır: mütləq
  rəqəmlər real istifadəçidən pis olur, amma əvvəl/sonra fərqi yenə də görünür. Son yoxlama üçün
  minify olunmuş (R8) build götürün — class merging kimi problemlər yalnız orada çıxır.
- Emulatorda fərqə baxın, mütləq rəqəmlərə yox. Startup üçün aşağı/orta səviyyəli real cihaz daha dəqiqdir.
- Yeni quraşdırılmış app-ın davranışını görmək üçün `--compile verify`, istifadəçidəki tipik vəziyyət
  üçün `--compile speed-profile` istifadə edin. Hesabat başlığında cari vəziyyət (`Kod vəziyyəti`) yazılır.
- Run zamanı cihazla işləməyin; ekran açıq qalsın.

## Struktur

```
devcheck/
  devcheck.py              CLI
  lib/adb.py               adb wrapper
  lib/runner.py            ssenari icrası, run-ların toplanması
  lib/parsers.py           am start / gfxinfo / meminfo / logcat parser-ləri
  lib/perfetto.py          trace yazmaq və atrace bölmələrini oxumaq (trace_processor-suz)
  lib/report.py            metrikalar, limitlər, baseline müqayisəsi
  lib/report_template.html hesabatın görünüşü
  scenarios/               ssenarilər
  results/                 nəticələr (git-ə düşmür)
```

## DevCheck app (desktop)

Problemin təsvirini yazırsınız → app kodu analiz edir, səbəbi təxmin edir, cihaz üçün test ssenarisi qurur →
cihazda işlədir → hesabat və nəticə (təkrarlandı / təkrarlanmadı) çıxarır. Manual test checklist-i də verir.

Quraşdırma (bir dəfə, macOS, Node 18+):

```bash
app/desktop/macos/build.sh --install
```

Bu, `~/Applications/DevCheck.app` və Desktop-da `DevCheck` ikonu yaradır.

Giriş yolları:
- **Dock / menyu sətri ikonu**
- **⌃⌘D** istənilən proqramda: seçilmiş mətn (Jira, Slack, stack trace) yeni yoxlama olur; heç nə seçilməyibsə ekranın bir hissəsini seçib OCR ilə oxuyur. Seçimi kopyalamaq üçün bir dəfə Accessibility icazəsi lazımdır.
- **Brauzer:** http://localhost:4880
- **Terminal:** `node app/bin/devcheck-app.js new "təsvir"`
- **Lokal şəbəkə** (telefon, başqa Mac): Ayarlarda yandırın, token-li link göstərilir.

AI: terminalda `claude` qurulu və `/login` olunubsa, kodu özü oxuyan Claude Code istifadə olunur;
və ya `ANTHROPIC_API_KEY`. AI olmadan qaydalara əsaslanan analiz və şablon ssenari işləyir.

Məlumatlar `~/.devcheck/` qovluğunda saxlanır (silinənlər `~/.devcheck/trash`-a köçür).
Əl ilə edilməli addımlar (login, OTP) ssenaridə `pause` olur: app-da "Hazırdır, davam et" düyməsi çıxır.
