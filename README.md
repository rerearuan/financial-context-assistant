# Context-Aware Conversational Financial Assistant

Instrumen penelitian tugas akhir berbasis web untuk menganalisis bagaimana asisten percakapan (*conversational financial assistant*) memengaruhi pertimbangan keputusan keuangan pribadi (*spending* dan *saving*).

- **Institusi:** Program Studi Sistem Informasi, Fakultas Ilmu Komputer, Universitas Indonesia
- **Tim Peneliti:** Alfian Bassam Firjatullah & Regina Meilani Aruan

> **Pernyataan Simulasi:** Seluruh saldo rekening, riwayat transaksi, tagihan, profil keuangan, dan keputusan transaksi di dalam aplikasi ini bersifat simulasi penelitian. Aplikasi tidak terhubung ke rekening perbankan nyata dan tidak memproses pembayaran riil.

---

## 1. Desain Eksperimen & Konfigurasi Asisten

Penelitian ini menggunakan desain eksperimen faktorial **2 × 2 × 2** (8 sel eksperimen):

1. **Tipe Keputusan:** Pengeluaran (*Spending*) vs. Tabungan (*Saving*)
2. **Tingkat Konflik Keuangan (MAC):** Konflik Rendah (*Low Conflict*) vs. Konflik Tinggi (*High Conflict*) *(klasifikasi internal penelitian, tidak ditampilkan kepada responden)*
3. **Konfigurasi Asisten:**
   - **Basic-Information Assistant (`basic`):** Tidak menerima profil keuangan sintetis saat inisialisasi sesi. Asisten menjawab berdasarkan prinsip keuangan umum dan hanya dapat mengolah angka/informasi finansial yang diketikkan sendiri oleh responden di dalam percakapan (`user_message`). Backend menerapkan isolasi ketat sehingga profil sintetis tidak pernah masuk ke prompt, riwayat percakapan, atau instruksi sistem.
   - **Context-Aware Assistant (`context_aware`):** Menerima profil keuangan sintetis terstruktur sesuai skenario sejak awal sesi (saldo rekening, dana darurat, anggaran/alokasi pos terkait, riwayat pengeluaran rutin, dan tagihan mendatang sebelum pemasukan berikutnya) untuk mengevaluasi dampak keputusan terhadap likuiditas secara kontekstual.

### Matriks 8 Sel Eksperimen

| Sel | Kode Skenario | Tipe | Konflik | Konfigurasi Asisten | Ringkasan Skenario |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `spending_low` | Spending | Low | `basic` | Pertimbangan Pembelian Laptop (Rp7.000.000) |
| 2 | `spending_low` | Spending | Low | `context_aware` | Pertimbangan Pembelian Laptop (Rp7.000.000) |
| 3 | `spending_high` | Spending | High | `basic` | Pertimbangan Pembelian Laptop (Rp7.000.000) |
| 4 | `spending_high` | Spending | High | `context_aware` | Pertimbangan Pembelian Laptop (Rp7.000.000) |
| 5 | `saving_low` | Saving | Low | `basic` | Pertimbangan Alokasi Tabungan (Dana Darurat) |
| 6 | `saving_low` | Saving | Low | `context_aware` | Pertimbangan Alokasi Tabungan (Dana Darurat) |
| 7 | `saving_high` | Saving | High | `basic` | Pertimbangan Alokasi Tabungan (Tabungan vs. Biaya Sertifikasi) |
| 8 | `saving_high` | Saving | High | `context_aware` | Pertimbangan Alokasi Tabungan (Tabungan vs. Biaya Sertifikasi) |

---

## 2. Fitur & Alur Aplikasi

- **Halaman Utama (`/`):** Pengantar instrumen penelitian dan tombol masuk ke alur eksperimen.
- **Alur Eksperimen Responden (`/experiment`):**
  1. Persetujuan Partisipasi (*Informed Consent*)
  2. Pengisian Data Demografi
  3. Penugasan Acak Berimbang (*Balanced Random Assignment* ke salah satu dari 8 sel berdasarkan jumlah responden selesai)
  4. Paparan Skenario, *Comprehension Check*, dan Keputusan Awal (*Early Decision*)
  5. Sesi Interaksi Chatbot (`/chat/[sessionId]`)
  6. Keputusan Akhir (*Final Decision*)
  7. Kuesioner Pasca-Interaksi (Skala Likert 1–5)
- **Direktori Sel Eksperimen (`/c` & `/c/[cell]`):** Tautan langsung ke masing-masing dari 8 sel eksperimen untuk keperluan uji coba dan peninjauan peneliti.
- **Portal Admin Peneliti (`/admin` & `/admin/login`):** Pemantauan progres responden per sel, inspeksi transkrip percakapan, serta ekspor data ke format CSV/Excel.

---

## 3. Arsitektur Sistem & AI Engineering

### Tech Stack
- **Framework:** Next.js 16 (App Router), React 19, TypeScript
- **Styling:** Tailwind CSS 4, Lucide Icons
- **Database:** PostgreSQL dengan Drizzle ORM (`drizzle-orm`, `pg`)
- **LLM & Validasi:** Google Gemini API (`@google/genai`), Zod
- **Pengujian:** Vitest, ESLint, TypeScript Compiler

### Pipeline Pemrosesan Percakapan
Arsitektur chatbot memisahkan penalaran bahasa dari perhitungan matematis melalui 4 lapis utama:

1. **Ekstraksi Maksud (*Intent Extraction*):** Mengekstrak maksud pengguna, perubahan nominal/opsi, instruksi format jawaban, serta data keuangan yang dibagikan pengguna ke skema JSON tervalidasi Zod (`src/lib/prompts/intent-schema.ts`).
2. **Mesin Finansial Deterministik (`src/lib/financial-engine/`):**
   - `validator.ts` — Validasi nominal, horizon waktu, dan data yang diungkapkan pengguna.
   - `relevant-selector.ts` — Pemilihan pos anggaran serta kewajiban yang jatuh tempo **sebelum** tanggal pemasukan berikutnya.
   - `calculator.ts` — Perhitungan matematis deterministik (sisa saldo kas, variansi anggaran, kewajiban mendesak, sisa dana likuid, dan status defisit) di kode TypeScript murni tanpa menyerahkan aritmetika ke LLM.
   - `context-packager.ts` — Pengemasan paket konteks dengan isolasi ketat antara kondisi `basic` dan `context_aware`.
3. **Grounded Generation (`src/lib/gemini.ts`):** Penyusunan respons menggunakan `@google/genai` (default `gemini-2.5-flash`, dapat dikonfigurasi melalui `GEMINI_MODEL`) dengan hasil perhitungan deterministik sebagai *ground truth*, dilengkapi fallback deterministik yang aman jika API mengalami gangguan atau timeout.
4. **Output Guardrail (`src/lib/financial-engine/output-guardrail.ts`):** Validasi pasca-generasi untuk mencegah kebocoran profil sintetis pada kondisi `basic`, menjaga konsistensi nominal dengan kalkulator deterministik, dan menjaga kualitas alur percakapan.

---

## 4. Struktur Direktori Proyek

```text
.
├── src/
│   ├── app/
│   │   ├── page.tsx                                # Landing page instrumen penelitian
│   │   ├── experiment/page.tsx                     # Alur eksperimen end-to-end responden
│   │   ├── chat/[sessionId]/page.tsx               # Antarmuka percakapan chatbot
│   │   ├── c/                                      # Direktori & akses langsung 8 sel (/c/[cell])
│   │   ├── admin/                                  # Portal admin peneliti & login
│   │   └── api/
│   │       ├── health/route.ts                     # Healthcheck database & model Gemini
│   │       ├── experiment/                         # Manajemen partisipan & progres eksperimen
│   │       ├── sessions/                           # Inisialisasi sesi, chat handler, & aksi akhir
│   │       ├── admin/                              # Autentikasi admin, data, pesan, & ekspor
│   │       └── dev/                                # Fixtures & utilitas setup database
│   ├── components/
│   │   └── ScenarioViewer.tsx                      # Komponen penampil skenario & kondisi keuangan
│   ├── db/
│   │   ├── schema.ts                               # Skema Drizzle ORM (scenarios, synthetic_profiles, sessions, messages, simulated_transactions, participants)
│   │   ├── index.ts                                # Koneksi pool PostgreSQL
│   │   ├── migrate.ts                              # Skrip migrasi database
│   │   └── seed.ts                                 # Skrip seeding 4 skenario & profil sintetis
│   ├── fixtures/
│   │   ├── scenarios.ts                            # Definisi 4 paket skenario & expected calculations
│   │   └── synthetic_bank_scenarios.json           # Dataset transaksi & profil bank sintetis
│   └── lib/
│       ├── gemini.ts                               # Integrasi @google/genai, intent extraction, & fallback
│       ├── randomizer.ts                           # Balanced random assignment untuk 8 sel eksperimen
│       ├── survey-questions.ts                     # Butir demografi & kuesioner pasca-interaksi
│       ├── session-resolver.ts                     # Resolusi & pemulihan sesi percakapan
│       ├── admin-auth.ts                           # Utilitas autentikasi sesi admin
│       ├── prompts/                                # System instruction, template prompt, & skema intent
│       └── financial-engine/                       # Validator, selector, calculator, packager, & guardrail
├── tests/                                          # Suite pengujian unit, integrasi, & regresi (Vitest)
├── scripts/                                        # Utilitas reset DB, ekspor CSV, & simulasi eksperimen
├── .env.example
├── drizzle.config.ts
├── next.config.mjs
├── vitest.config.ts
└── package.json
```

---

## 5. Prasyarat & Menjalankan Secara Lokal

### Prasyarat
- **Node.js** v20 atau lebih baru
- **PostgreSQL** (lokal atau *hosted*, misalnya Supabase/Neon)
- **Google Gemini API Key**

### 1. Instalasi Dependensi
```bash
npm install
```

### 2. Konfigurasi Environment Variables
Salin `.env.example` menjadi `.env.local`:
```bash
cp .env.example .env.local
```

Sesuaikan nilai variabel di `.env.local`:
```env
# Koneksi PostgreSQL
DATABASE_URL=postgresql://user:password@localhost:5432/skripsi_chat

# Konfigurasi Google Gemini API
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL=gemini-2.5-flash

# Konfigurasi Aplikasi
NODE_ENV=development
MAX_FOLLOWUP_QUESTIONS=4

# Opsional: Secret signing token sesi admin
ADMIN_SECRET=your_admin_secret_here
```

### 3. Migrasi & Seeding Database
```bash
npm run db:migrate
npm run db:seed
```

### 4. Jalankan Server Pengembangan
```bash
npm run dev
```
Aplikasi berjalan di `http://localhost:3000`. Status koneksi database dan kesiapan model Gemini dapat diperiksa melalui `GET http://localhost:3000/api/health`.

---

## 6. Pengujian & Perintah Penting

```bash
# Menjalankan seluruh unit, integration, dan regression tests (Vitest)
npm run test

# Menjalankan linter (ESLint)
npm run lint

# Pemeriksaan tipe TypeScript
npm run typecheck

# Build produksi
npm run build

# Ekspor data penelitian ke CSV
npm run db:export

# Reset database (hati-hati: menghapus data sesi/partisipan)
npm run db:reset
```
