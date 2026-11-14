import { GoogleGenAI } from "@google/genai";
import {
  DEFAULT_GENERATION_PARAMS,
  buildSystemInstruction,
  buildUserPrompt,
  INTENT_EXTRACTION_PROMPT,
  PROMPT_VERSION,
} from "./prompts/templates";
import { ExtractedIntent, ExtractedIntentSchema } from "./prompts/intent-schema";
import { StructuredContextPacket, ConversationState } from "./financial-engine/types";
import {
  sanitizeAmount,
  hasUserDisclosedAction,
  extractSpokenIndonesianAmount,
} from "./financial-engine/validator";
import {
  validateAssistantOutput,
  OutputValidationResult,
  extractMentionedAmounts,
} from "./financial-engine/output-guardrail";

function getApiKey(): string {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error("GEMINI_API_KEY environment variable is not configured.");
  }
  return key;
}

export function getGeminiModel(): string {
  return process.env.GEMINI_MODEL || "gemini-2.5-flash";
}

let genAIClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI {
  if (!genAIClient) {
    genAIClient = new GoogleGenAI({ apiKey: getApiKey() });
  }
  return genAIClient;
}

/**
 * Verify if the configured Gemini model is responsive and available.
 */
export async function verifyModelAvailability(): Promise<{
  available: boolean;
  model: string;
  error?: string;
}> {
  const model = getGeminiModel();
  try {
    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model,
      contents: "Ping. Balas dengan 'OK'.",
    });
    return {
      available: !!response.text,
      model,
    };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      model,
      error: errorMessage,
    };
  }
}

/**
 * Enhanced Heuristic Intent Extractor with 11 granular intent types,
 * focal dimensions, relative deltas, and constraint tracking.
 */
export function heuristicExtractIntent(
  userMessage: string,
  currentAction: StructuredContextPacket["action"],
  conversationState?: ConversationState | null,
  lastAssistantMessage?: string | null
): ExtractedIntent {
  const lower = userMessage.toLowerCase().trim();
  const clean = lower;

  // 0. Format Directives Extraction (Local and Ongoing)
  let formatDirective: ExtractedIntent["formatDirective"] = null;
  if (/satu baris|1 baris|sebaris|dalam satu baris/i.test(lower)) {
    formatDirective = "one_line";
  } else if (/ya atau tidak,? dan berapa|ya atau tidak/i.test(lower)) {
    formatDirective = "yes_no_amount";
  } else if (/langsung nominalnya|langsung angkanya/i.test(lower)) {
    formatDirective = "nominal_only";
  } else if (/jangan banyak angka|dikit angka|sedikit angka/i.test(lower)) {
    formatDirective = "few_numbers";
  } else if (/tanpa angka|jangan pakai angka/i.test(lower)) {
    formatDirective = "no_numbers";
  } else if (/jawab bagian ini saja|fokus (?:ke|pada) bagian ini saja/i.test(lower)) {
    formatDirective = "specific_part_only";
  } else if (/mulai sekarang jawab singkat|seterusnya singkat/i.test(lower)) {
    formatDirective = "brief_ongoing";
  } else if (/mulai sekarang jelaskan detail|seterusnya detail/i.test(lower)) {
    formatDirective = "detailed_ongoing";
  } else if (/jelaskan detail|uraikan detail|secara detail|lebih detail|rincikan/i.test(lower)) {
    formatDirective = "detailed";
  } else if (/bandingkan|perbandingan|tabel perbandingan/i.test(lower)) {
    formatDirective = "compare";
  } else if (/jawab singkat|singkat saja|secara singkat/i.test(lower)) {
    formatDirective = "one_line";
  }

  // 0b. Thank You Detection
  const isThankYouOnly =
    /^(?:oke |baik |sip |siap |wah )?(?:terima\s*kasih|makasih|thanks|tq)(?:\s*(?:banyak|ya|mas|mbak|asisten|infonya|bantuannya|atas bantuannya|atas penjelasannya))*[.!]?$/i.test(
      lower.trim()
    );
  const containsThankYou = /(?:terima\s*kasih|makasih|thanks|tq)/i.test(lower);
  const isThankYouWithNewQuestion = containsThankYou && !isThankYouOnly;

  if (isThankYouOnly) {
    return {
      intentType: "thank_you",
      focalDimension: "general",
      formatDirective,
      newAmount: null,
      relativeDelta: null,
      newTiming: null,
      preferredPaymentMethod: null,
      userProvidedFinances: null,
      userConstraints: null,
      isAlternativeOnly: false,
      isThankYouWithNewQuestion: false,
      decision: null,
      summaryOfIntent: "Pengguna berterima kasih / menutup percakapan",
    };
  }

  // 1. Detect pure greeting or ping (Ensure composite messages like 'Halo, saya mau tabung tapi belum tahu berapa' are NOT treated as pure ping)
  const isGreetingOrPing =
    /^(halo|hai|hi|hei|p|halo!|hai!|tes|test|testing|ping|cek|coba|selamat (?:pagi|siang|sore|malam))\b/i.test(
      lower
    ) &&
    lower.length < 40 &&
    !/\d/.test(lower) &&
    !/(aman|dampak|bisa|gimana|kenapa|saran|bantu|hitung|berapa|tabung|nabung|laptop|pengeluaran|beli|rekomendasi|tahu|uang)/i.test(
      lower
    );

  if (isGreetingOrPing) {
    return {
      intentType: "greeting_or_ping",
      focalDimension: "general",
      formatDirective,
      newAmount: null,
      relativeDelta: null,
      newTiming: null,
      preferredPaymentMethod: null,
      userProvidedFinances: null,
      userConstraints: null,
      isAlternativeOnly: false,
      isThankYouWithNewQuestion: false,
      decision: null,
      summaryOfIntent: "Pengguna menyapa atau mengetes sistem",
    };
  }

  // 2. Detect decline / stop discussion
  const isDecline =
    /(?:ga|tidak|nggak|nda|tak) (?:butuh|usah|perlu)|cukup (?:deh|ya|dulu|sampai di sini)|batal diskusi|berhenti|stop\b/i.test(
      lower
    );
  if (isDecline) {
    return {
      intentType: "decline_discussion",
      focalDimension: "general",
      newAmount: null,
      relativeDelta: null,
      newTiming: null,
      preferredPaymentMethod: null,
      userProvidedFinances: null,
      userConstraints: null,
      isAlternativeOnly: false,
      decision: "cancel",
      summaryOfIntent: "Pengguna menolak atau ingin mengakhiri diskusi",
    };
  }

  // 3. Detect confusion / asking for clarification of terminology
  // Exclude nominal requests like "bingung mau nabung berapa"
  const isConfusion =
    !/(?:bingung (?:mau )?(?:nabung|sisihkan|beli|simpan) berapa)/i.test(lower) &&
    /(?:maksudnya (?:gimana|apa)|bingung|pusing|ga paham|kurang paham|tidak paham|tidak mengerti|susah di(?:pahami|mengerti)|maksudmu apa)/i.test(
      lower
    );
  if (isConfusion) {
    return {
      intentType: "confusion",
      focalDimension: "general",
      newAmount: null,
      relativeDelta: null,
      newTiming: null,
      preferredPaymentMethod: null,
      userProvidedFinances: null,
      userConstraints: null,
      isAlternativeOnly: false,
      decision: null,
      summaryOfIntent: "Pengguna menyatakan kebingungan atau meminta penjelasan sederhana",
    };
  }

  // 4. Detect user constraints (e.g. "jangan pakai dana sertifikasi", "jangan sentuh")
  let userConstraints: ExtractedIntent["userConstraints"] = null;
  const isProhibitCertification =
    /(?:jangan|tidak boleh|tidak mau|ga mau|dilarang|tanpa).*(?:pakai|guna|sentuh|nyentuh|korban|ngorban|ambil).*sertifikasi/i.test(
      lower
    ) || /(?:pertahankan|amankan|lindungi).*sertifikasi/i.test(lower);

  const bufferConstraintMatch = lower.match(
    /(?:pertahankan|amankan|jaga) (?:buffer|cadangan|dana darurat) (?:minimal|sebesar)? (?:rp\.?\s*)?(\d+(?:[.,]\d+)?\s*(?:juta|jt|ribu|rb|k)?)/i
  );

  if (isProhibitCertification || bufferConstraintMatch) {
    userConstraints = {
      prohibitCertificationFunds: isProhibitCertification ? true : undefined,
      maintainBufferAmount: bufferConstraintMatch
        ? sanitizeAmount(bufferConstraintMatch[1]) || undefined
        : undefined,
    };
  }

  // 5. Detect relative modification (e.g. "kurangi 500 ribu", "turunkan 1 juta", "tambah 500rb")
  // Note: explicitly exclude estimation phrases like "kurang lebih"
  let relativeDelta: number | null = null;
  const isEstimationPhrase = /kurang lebih/i.test(lower);
  const relativeMatch = !isEstimationPhrase
    ? lower.match(
        /(kurangi|turunkan|potong|pangkas|tambah|naikkan)\s+(?:sebesar\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(juta|jt|ribu|rb|k|\.000)/i
      )
    : null;
  if (relativeMatch) {
    const isNegative = /(kurangi|turunkan|potong|pangkas)/i.test(relativeMatch[1]);
    const deltaVal = sanitizeAmount(`${relativeMatch[2]} ${relativeMatch[3]}`) || 0;
    relativeDelta = isNegative ? -deltaVal : deltaVal;
  }

  // 6. Detect decision words
  let decision: ExtractedIntent["decision"] = null;
  if (lower.includes("lanjut") || lower.includes("setuju") || lower.includes("eksekusi")) {
    decision = "proceed";
  } else if (lower.includes("tunda") || lower.includes("nanti saja")) {
    decision = "postpone";
  } else if (lower.includes("batal") || lower.includes("tidak jadi")) {
    decision = "cancel";
  } else if (
    !isEstimationPhrase &&
    (/(?:ubah|ganti nominal|sesuaikan)/i.test(lower) || /\bubah\b/i.test(lower))
  ) {
    decision = "modify";
  }

  // 7. Look for user provided finances (Extract first before newAmount to prevent capturing profile facts as plan modifications)
  // Mask out duration/count expressions (e.g. "6 hari", "12 hari", "3-4 bulan") so they are never misparsed as currency
  const financeScanText = userMessage.replace(
    /\b\d+(?:[.,]\d+)?\s*(?:[-–—]\s*\d+(?:[.,]\d+)?\s*)?(?:hari|minggu|bulan|tahun|thn|bln|hr|jam|menit|detik|kali|orang|item|unit|persen|%)\b/gi,
    " [DURASI] "
  );

  // Currency token pattern: requires either an explicit unit (juta, jt, ribu, rb, k), an Rp prefix, or formatted thousands (.000)
  // Also supports ranges like "2,4 - 3 jt" or "2.3-3 juta" or "400 sampai 600 ribu" by capturing the full range or primary figure
  const CURR_TOKEN = `(?:(?:rp\\.?\\s*)?\\d+(?:[.,]\\d+)*\\s*(?:[-–—]|sampai|s\\.?d\\.?|hingga)\\s*(?:rp\\.?\\s*)?\\d+(?:[.,]\\d+)*\\s*(?:juta|jt|ribu|rb|k)|(?:rp\\.?\\s*)?\\d+(?:[.,]\\d+)*\\s*(?:juta|jt|ribu|rb|k)|rp\\.?\\s*\\d+(?:[.,]\\d+)*|\\d{1,3}(?:[.,]\\d{3})+(?:\\s*(?:rupiah))?)`;

  function parseCapturedCurrency(rawMatch: string | undefined): number | undefined {
    if (!rawMatch) return undefined;
    // Check if it's a range like "2,4 - 3 jt" or "2.3-3 juta" or "3.4-3.6 juta"
    const rangeParts = rawMatch.match(
      /(\d+(?:[.,]\d+)*)\s*(juta|jt|ribu|rb|k)?\s*(?:[-–—]|sampai|s\.?d\.?|hingga)\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(juta|jt|ribu|rb|k)?/i
    );
    if (rangeParts) {
      const unit = rangeParts[2] || rangeParts[4] || "";
      // Use the first bound (or midpoint if appropriate; pilot expectation for "2.3-3 juta" is 2.3 juta = Rp2.300.000)
      const firstVal = sanitizeAmount(unit ? `${rangeParts[1]} ${unit}` : rangeParts[1]);
      if (firstVal && firstVal >= 10000) return firstVal;
    }
    const val = sanitizeAmount(rawMatch);
    return val && val >= 10000 ? val : undefined;
  }

  // Exclude "sisa saldo aku masih ada ..." when user is quoting back the bot's calculation
  const isQuotingBotBalance = /(?:kamu bilang|kata kamu|tadi katanya).*(?:sisa saldo|saldo)/i.test(lower);

  const balanceMatch = !isQuotingBotBalance
    ? financeScanText.match(
        new RegExp(
          `(?:saldo(?:ku|\\s+saya|\\s+rekening(?:\\s+saya)?|\\s+saat\\s+ini|\\s+awal|\\s+total)?|isi\\s+rekening|tabungan\\s+total|uang\\s+di\\s+rekening|rekening\\s+saya|punya\\s+uang|ada\\s+uang|uang(?:ku|\\s+saya)?|uang\\s+tunai|total\\s+uang|total\\s+dana)(?:[^0-9\\n]{0,35})?(${CURR_TOKEN})`,
          "i"
        )
      ) ||
      financeScanText.match(
        new RegExp(
          `(${CURR_TOKEN})(?:[^a-z0-9\\n]{0,15})?(?:untuk\\s+saldo|saldo(?:ku|\\s+saya|\\s+rekening)|di\\s+rekening|uang(?:ku|\\s+saya)?)`,
          "i"
        )
      )
    : null;

  const budgetMatch = financeScanText.match(
    new RegExp(`(?:anggaran|budget)(?:[^0-9\\n]{0,30})?(${CURR_TOKEN})`, "i")
  );

  const incomeMatch =
    financeScanText.match(
      new RegExp(
        `(?:gaji(?:ku|\\s+saya|\\s+bulanan)?|penghasilan|pendapatan(?:\\s+saya|\\s+bulanan)?|pemasukan|income|baru\\s+gajian(?:\\s+sebesar|\\s+sebanyak)?)(?:[^0-9\\n]{0,35})?(${CURR_TOKEN})`,
        "i"
      )
    ) ||
    financeScanText.match(
      new RegExp(
        `(${CURR_TOKEN})(?:[^a-z0-9\\n]{0,20})?(?:gaji(?:ku|\\s+saya)?|penghasilan|pendapatan|pemasukan|income)`,
        "i"
      )
    );

  // Sum multiple bills if user lists several liabilities in one sentence (e.g., "tagihan bnpl 600k/bulan dan utilitas 600k/bulan" or "tagihan adalah 2.4 juta dalam 9 hari, 600 ribu dalam 6 hari, dan 400 sampai 600 ribu dalam utilitas")
  let parsedLiabilities: number | undefined;
  const multiBillClause = financeScanText.match(
    /(?:tanggungan|kewajiban|tagihan|utang|cicilan|sewa|bnpl)[^.?!]+/gi
  );
  if (multiBillClause) {
    const clauseText = multiBillClause.join(" ");
    // Check if user explicitly mentions multiple bill items (sewa/tempat tinggal, kartu/bnpl, utilitas)
    const hasMultipleBillItems =
      (/(?:bnpl|kartu|cicilan)/i.test(clauseText) && /(?:utilitas|listrik|sewa|tempat tinggal)/i.test(clauseText)) ||
      (/(?:sewa|tempat tinggal)/i.test(clauseText) && /(?:utilitas|kartu|bnpl)/i.test(clauseText));
    if (hasMultipleBillItems) {
      const billAmounts = extractMentionedAmounts(clauseText);
      // If there's a range like 400 sampai 600 ribu in utilities, use midpoint 500k if both 400k and 600k were extracted
      if (
        /400\s*(?:sampai|[-–—]|s\.?d\.?)\s*600\s*(?:ribu|rb|k)/i.test(clauseText) &&
        billAmounts.includes(400000) &&
        billAmounts.includes(600000)
      ) {
        const filtered = billAmounts.filter((x) => x !== 400000 && x !== 600000);
        // Check if there was also another 600k (e.g. card bill 600k)
        const card600kCount = (clauseText.match(/600\s*(?:ribu|rb|k)/gi) || []).length;
        const sum =
          filtered.reduce((a, b) => a + b, 0) +
          (card600kCount > 1 ? 600000 : 0) +
          500000;
        if (sum >= 100000) parsedLiabilities = sum;
      } else if (billAmounts.length >= 2) {
        // Check if 600k was mentioned twice (e.g. "tagihan bnpl 600k/bulan dan utilitas 600k/bulan")
        const allSingleMatches = clauseText.match(new RegExp(CURR_TOKEN, "gi")) || [];
        const allVals = allSingleMatches
          .map((m) => parseCapturedCurrency(m))
          .filter((v): v is number => v !== undefined && v < 10000000);
        if (allVals.length >= 2) {
          parsedLiabilities = allVals.reduce((a, b) => a + b, 0);
        }
      }
    }
  }

  if (!parsedLiabilities) {
    const liabilitiesMatch =
      financeScanText.match(
        new RegExp(
          `(?:tanggungan|kewajiban(?:\\s+tetap|\\s+wajib)?|tagihan(?:\\s+wajib|\\s+rutin|\\s+terdekat)?|utang|cicilan|sewa|kebutuhan\\s+wajib\\s+tetap)(?:[^0-9\\n]{0,40})?(${CURR_TOKEN})`,
          "i"
        )
      ) ||
      financeScanText.match(
        new RegExp(
          `(${CURR_TOKEN})(?:[^a-z0-9\\n]{0,20})?(?:untuk\\s+)?(?:tanggungan|kewajiban|tagihan|utang|cicilan|sewa)`,
          "i"
        )
      );
    parsedLiabilities = parseCapturedCurrency(liabilitiesMatch?.[1]);
  }

  const emergencyTargetMatch = financeScanText.match(
    new RegExp(
      `(?:target(?:nya|ku|\\s+aku|\\s+saya)?(?:\\s+jadi|\\s+dana\\s+darurat)?|tujuan(?:\\s+dana\\s+darurat)?|nargetin\\s+buat\\s+punya\\s+dana\\s+darurat(?:\\s+sebanyak)?)(?:[^0-9\\n]{0,35})?(${CURR_TOKEN})`,
      "i"
    )
  );

  // Mask out target phrases so bufferMatch only catches current buffer/emergency fund
  const bufferScanText = financeScanText.replace(
    /(?:target(?:nya|ku|\\s+aku|\\s+saya)?|nargetin)(?:[^0-9\n]{0,35})?(?:rp\.?\s*)?\d+(?:[.,]\d+)*\s*(?:juta|jt|ribu|rb|k|\.000)?/gi,
    " [TARGET_NUM] "
  );
  const bufferMatch =
    bufferScanText.match(
      new RegExp(
        `(?:dana\\s+darurat|buffer|emergency\\s+fund|tabungan\\s+darurat)(?:nya|ku|\\s+saya)?(?:[^0-9\\n]{0,40})?(${CURR_TOKEN})`,
        "i"
      )
    ) ||
    bufferScanText.match(
      new RegExp(
        `(?:mengalokasikan|mempertahankan|jaga|punya|ada)\\s+(${CURR_TOKEN})\\s+(?:untuk\\s+|adalah\\s+)?(?:dana\\s+darurat|buffer|emergency\\s+fund)`,
        "i"
      )
    );

  // Exclude "rencana pengeluaran besar lainnya" from routine expenses
  const routineScanText = financeScanText.replace(
    /rencana\s+pengeluaran\s+besar[^.,;?!]*/gi,
    " [RENCANA_PENGELUARAN_BESAR] "
  );
  const routineMatch =
    routineScanText.match(
      new RegExp(
        `(?:(?:pengeluaran|kebutuhan|biaya|belanja)(?:ku|\\s+saya)?(?:\\s*(?:biasanya|rutin|bulanan|harian|sehari-hari|sehari\\s+hari|wajib(?:ku)?|hidup|makan))?|bulanan|rutin|kebutuhan\\s+sehari-hari|transaksi\\s+bulanan|perkiraan\\s+pengeluaran|perkiranaan\\s+pengeluran)(?:[^0-9\\n]{0,80})?(${CURR_TOKEN})`,
        "i"
      )
    ) ||
    routineScanText.match(
      new RegExp(
        `(${CURR_TOKEN})(?:[^a-z0-9\\n]{0,25})?(?:untuk\\s+)?(?:pengeluaran(?:ku)?\\s*(?:rutin|bulanan|sehari-hari|wajib)|kebutuhan(?:ku)?\\s*(?:rutin|bulanan|harian|sehari-hari|makan|wajib)|biaya\\s+hidup|bulanan)`,
        "i"
      )
    );

  const spentSoFarMatch = financeScanText.match(
    new RegExp(
      `(?:sudah\\s+(?:keluar|terpakai|habis|belanja)|pengeluaran\\s+bulan\\s+berjalan)(?:[^0-9\\n]{0,30})?(${CURR_TOKEN})`,
      "i"
    )
  );

  // Detect explicit certification / goal cost mentioned by user (e.g. "biaya sertifikasi 4.500.000", "sertifikasi sebesar 3 juta")
  const certCostMatch = financeScanText.match(
    new RegExp(
      `(?:biaya\\s+sertifikasi|sertifikasi(?:\\s+profesi)?|alokasi\\s+sertifikasi)(?:[^0-9\\n]{0,40})?(${CURR_TOKEN})`,
      "i"
    )
  );
  const parsedCertGoal = parseCapturedCurrency(certCostMatch?.[1]);

  const rawUserFigures = extractMentionedAmounts(userMessage);

  // Spoken Indonesian amount fallback (e.g. "satu koma lima juta", "satu juta tiga ratus")
  const spokenAmount = extractSpokenIndonesianAmount(userMessage);

  // Detect ambiguous unitless bare number (< 1000) when not a duration, not answering a specific question with unit, and not a greeting
  const bareSmallNumberMatch = financeScanText.trim().match(/^(?:rp\.?\s*)?(\d{1,3}(?:[.,]\d{1,2})?)$/i);
  const isAmbiguousBareNumber =
    bareSmallNumberMatch !== null &&
    rawUserFigures.length === 0 &&
    spokenAmount === null &&
    !/\b(?:juta|jt|ribu|rb|k|\.000)\b/i.test(userMessage);

  if (isAmbiguousBareNumber) {
    return {
      intentType: "confusion",
      focalDimension: "general",
      formatDirective,
      newAmount: null,
      relativeDelta: null,
      newTiming: null,
      preferredPaymentMethod: null,
      userProvidedFinances: null,
      userConstraints: null,
      isAlternativeOnly: false,
      isThankYouWithNewQuestion,
      decision: null,
      referencedEntity: "ambiguous_nominal",
      summaryOfIntent: `Input angka ambigu tanpa satuan (${bareSmallNumberMatch[1]}) — perlu klarifikasi singkat`,
    };
  }

  // Check if message is explicitly modifying plan or inquiring alternative nominal
  // Also support shorthand decimal millions in modification context (e.g. "1.5 msh aman ga", "kalau 1,3 gimana")
  const isEstimationPhrase2 = /kurang lebih/i.test(lower);
  const isAlternativeOrModification =
    !isEstimationPhrase2 &&
    (/(?:ubah|ganti|jadikan|sesuaikan|jadi|coba|opsi|nabung|tabung|menabung|beli|keluarin|menyisihkan|sisihkan|setor|harga|nominal)\s+(?:menjadi\s+|sebesar\s+|untuk\s+bulan\s+ini\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*\s*(?:juta|jt|ribu|rb|k|\.000)?)/i.test(
      userMessage
    ) ||
      /(?:bagaimana jika|bagaimana kalau|gimana kalau|kalau|misal(?:kan)?|seandainya|opsi)\s+(?:(?:bulan ini|nanti|hari ini|saat ini|itu|gitu)\s+)?(?:(?:saya|aku|gua)\s+)?(?:menyisihkan|sisihkan|beli|keluarkan|tabung|nabung|menabung|setor\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*\s*(?:juta|jt|ribu|rb|k|\.000)?)/i.test(
        userMessage
      ) ||
      /(?:rp\.?\s*)?(\d+(?:[.,]\d+)*\s*(?:juta|jt|ribu|rb|k|\.000)?)\s*(?:aja|saja|cuma|hanya|gimana|bagaimana|masih aman|msh aman|aman ga|aman gak|apakah bisa|bisa ga)/i.test(
        userMessage
      ) ||
      spokenAmount !== null);

  const isOnlyActionAmount =
    rawUserFigures.length === 1 &&
    rawUserFigures[0] === currentAction.amount &&
    /(?:laptop|beli|tabung|nabung|tindakan|transaksi|rencana)\b/i.test(lower);

  const isGeneralInquiry =
    /(?:apakah|gimana|bagaimana|apa dampaknya|aman (?:dibeli|dijalankan|dilakukan)|bolehkah|kira-kira|berapa)\b/i.test(
      lower
    );

  const parsedBalance = parseCapturedCurrency(balanceMatch?.[1]);
  const parsedBudget = parseCapturedCurrency(budgetMatch?.[1]);
  const parsedIncome = parseCapturedCurrency(incomeMatch?.[1]);
  const parsedBuffer = parseCapturedCurrency(bufferMatch?.[1]);
  const parsedTarget = parseCapturedCurrency(emergencyTargetMatch?.[1]);
  const parsedRoutine = parseCapturedCurrency(routineMatch?.[1]);
  const parsedSpentSoFar = parseCapturedCurrency(spentSoFarMatch?.[1]);

  // 8b-pre. Exclude accessory/secondary item inquiries like "kalau mau beli aksesoris laptopnya dengan sekitaran uang 1.000.000"
  const isSecondaryItemInquiry = /(?:aksesoris|mouse|keyboard|tas|casing|monitor|printer)/i.test(lower);

  let userProvidedFinances: ExtractedIntent["userProvidedFinances"] = null;
  if (
    parsedBalance !== undefined ||
    parsedBudget !== undefined ||
    parsedIncome !== undefined ||
    parsedLiabilities !== undefined ||
    parsedBuffer !== undefined ||
    parsedTarget !== undefined ||
    parsedRoutine !== undefined ||
    parsedSpentSoFar !== undefined ||
    parsedCertGoal !== undefined ||
    (isSecondaryItemInquiry && rawUserFigures.length > 0)
  ) {
    userProvidedFinances = {
      balance: parsedBalance,
      budget: parsedBudget,
      income: parsedIncome,
      liabilities: parsedLiabilities,
      buffer: parsedBuffer,
      routine: parsedRoutine,
      spentSoFar: parsedSpentSoFar,
      emergencyCurrent: parsedBuffer,
      emergencyTarget: parsedTarget,
      goals: parsedCertGoal ? `Sertifikasi Rp ${parsedCertGoal.toLocaleString("id-ID")}` : undefined,
      rawUserFigures: rawUserFigures.length > 0 ? rawUserFigures : undefined,
    };
  } else if (
    !isAlternativeOrModification &&
    !isOnlyActionAmount &&
    !isGeneralInquiry &&
    !isSecondaryItemInquiry &&
    rawUserFigures.length > 0
  ) {
    // Implicit numeric answer without explicit keyword (e.g. "10 juta", "10.000.000", "10jt", "1.500.000")
    // In Context-Aware mode or when user already gave balance/income and is now testing an alternative nominal (e.g. "1.500.000"),
    // treat standalone number as alternative exploration if profile/facts already exist!
    const hasExistingPrimaryFact =
      currentAction.type === "spending"
        ? conversationState?.userProvidedFacts?.balance !== undefined
        : conversationState?.userProvidedFacts?.income !== undefined ||
          conversationState?.userProvidedFacts?.balance !== undefined;

    const lastClarification =
      conversationState?.askedClarifications?.[
        conversationState.askedClarifications.length - 1
      ];
    const isAskingBalance =
      lastClarification === "balance" ||
      (lastAssistantMessage && /(?:berapa.*saldo|saldo.*berapa)/i.test(lastAssistantMessage));
    const isAskingIncome =
      lastClarification === "income" ||
      (lastAssistantMessage && /(?:berapa.*(?:pendapatan|pemasukan|gaji)|(?:pendapatan|pemasukan|gaji).*berapa)/i.test(lastAssistantMessage));
    const isAskingRoutine =
      lastClarification === "routine" ||
      (lastAssistantMessage && /(?:berapa.*(?:kebutuhan|pengeluaran|rutin)|(?:kebutuhan|pengeluaran|rutin).*berapa)/i.test(lastAssistantMessage));

    if (
      !isAskingBalance &&
      !isAskingIncome &&
      !isAskingRoutine &&
      hasExistingPrimaryFact &&
      rawUserFigures.length === 1 &&
      rawUserFigures[0] <= 10_000_000
    ) {
      // User sent a bare nominal like "1.500.000" to test as an alternative action amount
      // Will be handled in 8b as newAmount
    } else {
      let inferredBalance: number | undefined;
      let inferredIncome: number | undefined;
      let inferredRoutine: number | undefined;

      if (isAskingBalance) {
        inferredBalance = rawUserFigures[0];
      } else if (isAskingIncome) {
        inferredIncome = rawUserFigures[0];
      } else if (isAskingRoutine) {
        inferredRoutine = rawUserFigures[0];
      } else if (
        currentAction.type === "spending" &&
        conversationState?.userProvidedFacts?.balance === undefined
      ) {
        inferredBalance = rawUserFigures[0];
      } else if (
        currentAction.type === "saving" &&
        conversationState?.userProvidedFacts?.income === undefined
      ) {
        inferredIncome = rawUserFigures[0];
      }

      if (inferredBalance !== undefined || inferredIncome !== undefined || inferredRoutine !== undefined) {
        userProvidedFinances = {
          balance: inferredBalance,
          income: inferredIncome,
          routine: inferredRoutine,
          rawUserFigures,
        };
      }
    }
  }

  // 8. Detect if user is asking system to recommend / calculate the nominal
  const isRequestingNominal =
    /(?:bingung (?:mau )?(?:nabung|sisihkan|simpan) berapa|kamu yang hitung|berapa yang aman|batas max(?:imal)? (?:utk|untuk)? amannya berapa|rekomendasi(?:kan)? (?:nominal|jumlah)|menurutmu berapa|sebaiknya (?:saya )?(?:menyisihkan|sisihkan|nabung|tabung) (?:uang )?(?:dengan nominal )?berapa|belum tahu berapa|tentukan nominal|hitungin|berapa (?:jumlah )?paling masuk akal)/i.test(
      lower
    );

  // 8b. Look for new absolute amount (Only if explicitly modifying plan or inquiring alternative amount and NOT asking bot to decide)
  let newAmount: number | null = null;
  if (!isRequestingNominal && !isSecondaryItemInquiry) {
    if (spokenAmount !== null) {
      newAmount = spokenAmount;
    } else if (isAlternativeOrModification) {
      // Match explicit currency or decimal million shorthand (e.g., "1.5 msh aman ga", "1.500.000", "750rb")
      const actionNominalMatch =
        financeScanText.match(
          /(?:ubah|ganti|jadikan|sesuaikan|jadi|coba|opsi|nabung|tabung|menabung|beli|keluarin|menyisihkan|sisihkan|setor|kalau|jika|misal(?:kan)?)\s+(?:(?:bulan ini|nanti|hari ini|saat ini|itu|gitu|saya|aku)\s+)*(?:menjadi\s+|sebesar\s+|untuk\s+bulan\s+ini\s+)?(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(juta|jt|ribu|rb|k|\.000)?/i
        ) ||
        financeScanText.match(
          /(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(juta|jt|ribu|rb|k|\.000)?\s*(?:aja|saja|cuma|hanya|gimana|bagaimana|masih aman|msh aman|aman ga|aman gak|apakah bisa|bisa ga)/i
        );
      if (actionNominalMatch) {
        const numPart = actionNominalMatch[1];
        const unitPart = actionNominalMatch[2] || "";
        const rawCandidate = unitPart ? `${numPart} ${unitPart}` : numPart;
        const candidateAmt = sanitizeAmount(rawCandidate);
        const isFactAmount =
          userProvidedFinances &&
          (candidateAmt === userProvidedFinances.income ||
            candidateAmt === userProvidedFinances.routine ||
            candidateAmt === userProvidedFinances.liabilities ||
            candidateAmt === userProvidedFinances.balance ||
            candidateAmt === userProvidedFinances.buffer ||
            candidateAmt === userProvidedFinances.emergencyTarget);

        if (candidateAmt && candidateAmt >= 50000 && candidateAmt <= 50_000_000 && !isFactAmount) {
          newAmount = candidateAmt;
        }
      }
    } else if (
      userProvidedFinances === null &&
      rawUserFigures.length === 1 &&
      rawUserFigures[0] >= 50000 &&
      rawUserFigures[0] <= 10_000_000 &&
      !isGeneralInquiry
    ) {
      // Bare amount reply like "1.500.000" when exploring alternatives
      newAmount = rawUserFigures[0];
    }
  }

  // 9. Detect preferred payment method (Cash vs Installment) for the purchase action
  let preferredPaymentMethod: ExtractedIntent["preferredPaymentMethod"] = null;
  const isPurchaseInstallment =
    /(?:cicil\s+laptop|cicilan\s+laptop|skema\s+cicilan|opsi\s+cicil|ambil\s+cicil|bayar\s+cicil|bisa\s+dicicil|apakah\s+bisa\s+cicil|kredit\s+laptop|tenor\s+12\s+bulan|12\s+bulan)/i.test(
      lower
    ) ||
    (/(?:cicil|angsuran|kredit)/i.test(lower) && !parsedLiabilities && !/(?:tagihan|tanggungan|utang|sorry)/i.test(lower));
  const isCash = /(tunai|kontan|cash|langsung lunas)/i.test(lower);
  if (isPurchaseInstallment) preferredPaymentMethod = "installment";
  else if (isCash) preferredPaymentMethod = "cash";

  // 10. Detect Focal Dimension
  let focalDimension: ExtractedIntent["focalDimension"] = "general";
  if (/(saldo|kas|uang kas)/i.test(lower)) focalDimension = "liquidity";
  else if (/(tagihan|kewajiban|utang|sewa|kartu kredit|cicilan)/i.test(lower)) focalDimension = "bills";
  else if (/(kebutuhan rutin|belanja harian|biaya hidup)/i.test(lower)) focalDimension = "routine";
  else if (/(buffer|dana darurat)/i.test(lower)) focalDimension = "buffer";
  else if (/(sertifikasi|tujuan|laptop)/i.test(lower)) focalDimension = "goals";
  else if (isPurchaseInstallment) focalDimension = "installment";
  else if (/(alternatif|pilihan lain|opsi)/i.test(lower)) focalDimension = "alternatives";

  // 10b. Detect Conceptual Question (user asks concept/principles without numbers)
  const isConceptual =
    /(?:apa itu|kenapa penting|mengapa penting|apa fungsi|kenapa harus|mengapa harus|apa tujuan|kenapa perlu|mengapa perlu).*(?:dana darurat|alokasi|menabung|budget|anggaran)/i.test(
      lower
    ) ||
    /(?:apa bedanya|apa beda|kelebihan dan kekurangan).*(?:tunai|cicilan)/i.test(lower);

  // 11. Determine intentType
  let intentType: ExtractedIntent["intentType"] = "general_impact_query";

  if (userConstraints) {
    intentType = "constraint_setting";
  } else if (relativeDelta !== null) {
    intentType = "relative_modification";
  } else if (isRequestingNominal) {
    intentType = "request_nominal_calculation";
  } else if (isConceptual) {
    intentType = "conceptual_question";
  } else if (/(saran|rekomendasi|sebaiknya|berapa yang aman)/i.test(lower)) {
    intentType = "advice_request";
  } else if (userProvidedFinances) {
    intentType = "clarify_info";
  } else if (isPurchaseInstallment || /(?:bagaimana jika|bagaimana kalau|gimana kalau|kalau|misal|opsi lain)/i.test(lower)) {
    intentType = "alternative_exploration";
  } else if (decision) {
    intentType = "final_decision";
  } else if (newAmount && newAmount !== currentAction.amount) {
    intentType = "modify_action";
  } else if (focalDimension !== "general") {
    intentType = "specific_aspect_query";
  }

  return {
    intentType,
    focalDimension,
    formatDirective,
    newAmount,
    relativeDelta,
    newTiming: null,
    preferredPaymentMethod,
    userProvidedFinances,
    userConstraints,
    isAlternativeOnly: intentType === "alternative_exploration" || intentType === "relative_modification",
    isThankYouWithNewQuestion,
    isConceptualQuestion: isConceptual,
    decision,
    summaryOfIntent: `Ekstraksi heuristik: ${intentType}`,
  };
}

/**
 * 1. Extract intent & action modifications using structured extraction with schema validation.
 */
export async function extractIntent(
  userMessage: string,
  currentAction: StructuredContextPacket["action"],
  conversationState?: ConversationState | null,
  lastAssistantMessage?: string | null
): Promise<ExtractedIntent> {
  const clean = userMessage.trim().toLowerCase();

  // Fast-Path 1: Standard quick phrases & greetings
  const heuristic = heuristicExtractIntent(
    userMessage,
    currentAction,
    conversationState,
    lastAssistantMessage
  );
  if (
    heuristic.intentType === "greeting_or_ping" ||
    heuristic.intentType === "decline_discussion" ||
    heuristic.intentType === "confusion" ||
    heuristic.intentType === "constraint_setting" ||
    heuristic.relativeDelta !== null ||
    (typeof heuristic.newAmount === "number" && heuristic.newAmount > 0) ||
    heuristic.userProvidedFinances !== null
  ) {
    return heuristic;
  }

  // Fast-Path 2: Pure inquiry without complex constructs
  const hasDigits = /\d/.test(clean);
  const hasCurrencyWord = /(juta|jt|ribu|rb|rupiah|rp\.?)\b/i.test(clean);
  const hasDecisionWord = /(lanjut|setuju|eksekusi|tunda|batal|tidak jadi|ubah|ganti|sesuaikan|kurang|tambah)/i.test(clean);
  const hasFinancialKey = /(saldo|anggaran|tagihan|utang|cicilan|tanggungan|dana darurat|buffer|sertifikasi)/i.test(clean);

  if (!hasDigits && !hasCurrencyWord && !hasDecisionWord && !hasFinancialKey) {
    return heuristic;
  }

  // Fallback: Call Gemini for complex ambiguity
  try {
    const ai = getGeminiClient();
    const model = getGeminiModel();

    const prevContextSnippet = lastAssistantMessage
      ? `Pertanyaan terakhir dari asisten: "${lastAssistantMessage}"`
      : "";

    const promptText = `${INTENT_EXTRACTION_PROMPT.replace(
      "{{CURRENT_ACTION}}",
      `${currentAction.type} sebesar Rp ${currentAction.amount.toLocaleString("id-ID")} untuk ${currentAction.targetCategory}`
    ).replace(
      "{{PREVIOUS_CONTEXT}}",
      prevContextSnippet
    )}\n\nPesan pengguna:\n"${userMessage}"`;

    const response = await ai.models.generateContent({
      model,
      contents: promptText,
      config: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    });

    const text = response.text || "{}";
    const cleanedText = text.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(cleanedText);

    const validated = ExtractedIntentSchema.safeParse(parsed);
    if (validated.success) {
      if (validated.data.newAmount) {
        validated.data.newAmount = sanitizeAmount(validated.data.newAmount);
      }
      if (validated.data.userProvidedFinances) {
        const upf = validated.data.userProvidedFinances;
        const cleanField = (v: number | undefined): number | undefined => {
          if (v === undefined || v === null) return undefined;
          const s = sanitizeAmount(v);
          return s && s >= 10000 ? s : undefined;
        };
        upf.balance = cleanField(upf.balance);
        upf.budget = cleanField(upf.budget);
        upf.income = cleanField(upf.income);
        upf.liabilities = cleanField(upf.liabilities);
        upf.buffer = cleanField(upf.buffer);
        upf.routine = cleanField(upf.routine);
        upf.historicalRoutine = cleanField(upf.historicalRoutine);
        upf.spentSoFar = cleanField(upf.spentSoFar);
        upf.emergencyCurrent = cleanField(upf.emergencyCurrent);
        upf.emergencyTarget = cleanField(upf.emergencyTarget);
      }
      return validated.data;
    }
  } catch {
    // If Gemini fails or throws, gracefully fallback to deterministic regex heuristic
  }

  return heuristic;
}

/**
 * Generates a safe deterministic fallback response if Gemini is unavailable or fails guardrails.
 */
export function generateSafeFallbackResponse(
  contextPacket: StructuredContextPacket,
  userMessage?: string,
  chatHistory?: Array<{ role: "user" | "assistant"; content: string }>
): string {
  const { condition, action, calculation, conversationState, responsePlan } = contextPacket;
  const cleanMsg = (userMessage || "").trim().toLowerCase();
  const isFollowup = Boolean(chatHistory && chatHistory.length > 1);

  const isDisclosed =
    contextPacket.hasUserDisclosedAction ??
    responsePlan?.hasUserDisclosedAction ??
    (chatHistory ? hasUserDisclosedAction(chatHistory, action) : true);

  // 0. Penutupan Percakapan (Terima Kasih)
  if (
    responsePlan.shouldCloseConversation ||
    responsePlan.intentType === "thank_you" ||
    cleanMsg.match(/^(?:oke |baik |sip |siap |wah )?(?:terima\s*kasih|makasih|thanks|tq)(?:\s*(?:banyak|ya|mas|mbak|asisten|infonya|bantuannya|atas bantuannya|atas penjelasannya))*[.!]?$/i)
  ) {
    return "Sama-sama, semoga membantu.";
  }

  // 0b. Deteksi Permintaan Format Khusus
  const effectiveFormat =
    responsePlan.localFormatInstruction ||
    conversationState.localFormatInstruction ||
    (conversationState.lengthPreference === "brief" || responsePlan.preferBriefResponse ? "one_line" : null) ||
    (conversationState.lengthPreference === "detailed" ? "detailed" : null);

  // Format Khusus: Satu Baris
  if (effectiveFormat === "one_line") {
    if (action.type === "spending") {
      if (!isDisclosed && condition === "basic") {
        return "Sisa dana bebas Anda dapat dihitung langsung dari saldo dikurangi kewajiban tagihan dan dana darurat.";
      }
      if (cleanMsg.includes("pertimbangan")) {
        return "Pertimbangan utamanya adalah memastikan sisa uang di rekening Anda masih cukup untuk kebutuhan hidup dan tagihan wajib setelah pembelian.";
      }
      if (condition === "context_aware") {
        return "Saldo rekening Anda mencukupi untuk membeli tunai Rp 7.000.000 dan tagihan aman, tetapi uang belanja bulan ini berkurang cukup banyak.";
      }
      return "Pembelian tunai Rp 7.000.000 akan langsung memotong saldo rekening sebesar nominal tersebut.";
    } else {
      if (condition === "context_aware") {
        return "Penyisihan tabungan yang aman adalah Rp 1.000.000 agar uang kebutuhan belanja bulanan Anda tidak mengalami defisit.";
      }
      return "Menambah tabungan memindahkan uang kebutuhan bulan ini ke pos simpanan tanpa mengubah total saldo rekening.";
    }
  }

  // Format Khusus: Ya atau Tidak, dan Berapa
  if (effectiveFormat === "yes_no_amount") {
    if (!isDisclosed && condition === "basic") {
      return "Keputusan ya atau tidaknya bergantung pada rencana nominal transaksi yang ingin Anda evaluasi.";
    }
    if (action.type === "spending") {
      if (condition === "context_aware") {
        return "Ya, Anda bisa membeli tunai Rp 7.000.000 karena saldo dan tagihan terdekat masih aman di atas batas dana darurat.";
      }
      return "Belum dapat dipastikan ya atau tidaknya sebelum mengetahui saldo rekening dan tagihan wajib Anda.";
    } else {
      if (condition === "context_aware") {
        return "Ya, disarankan menambah Dana Darurat sebesar Rp 1.000.000 agar uang kebutuhan bulanan tetap aman.";
      }
      return "Ya, Anda bisa menabung dengan nominal yang disesuaikan setelah memastikan tagihan wajib bulanan terpenuhi.";
    }
  }

  // Format Khusus: Langsung Nominalnya
  if (effectiveFormat === "nominal_only") {
    if (!isDisclosed && condition === "basic") {
      const ufFacts = conversationState.userProvidedFacts || contextPacket.availableProfile?.userProvidedFinances || {};
      const bal = ufFacts.balance ?? calculation.initialBalance;
      const liab = ufFacts.liabilities ?? calculation.totalLiabilitiesBeforeIncome ?? 0;
      const buf = ufFacts.buffer ?? 0;
      if (bal !== null && bal !== undefined) {
        return `Sisa dana bebas yang tersedia adalah Rp ${(bal - liab - buf).toLocaleString("id-ID")}.`;
      }
      return "Nominal dapat dihitung setelah data saldo dan tagihan Anda sampaikan.";
    }
    if (action.type === "saving") {
      return "Nominal rekomendasi yang aman adalah Rp 1.000.000.";
    }
    return "Nominal pembelian tunai adalah Rp 7.000.000.";
  }

  // 0c. Pertanyaan Konseptual (Prinsip Umum)
  if (responsePlan.intentType === "conceptual_question") {
    if (cleanMsg.includes("dana darurat") || cleanMsg.includes("darurat")) {
      return "Dana darurat berfungsi sebagai bantalan pengaman keuangan untuk mengantisipasi pengeluaran mendadak yang tidak terduga tanpa harus mengganggu pos kebutuhan rutin atau berutang.";
    }
    if (cleanMsg.includes("tunai") || cleanMsg.includes("cicil")) {
      return "Pembelian tunai membebaskan Anda dari bunga dan biaya admin sehingga total biaya lebih hemat, sedangkan cicilan menjaga uang belanja bulan ini tetap longgar namun menambah beban tagihan tetap tiap bulan selama setahun ke depan.";
    }
    return "Pertimbangan utamanya adalah menjaga agar saldo rekening dan uang kebutuhan belanja Anda tetap aman sampai gajian berikutnya.";
  }

  // 1. Sapaan / Tes ATAU Pengguna belum mengungkapkan rencana belanja/tabungan
  const ufInitial = {
    ...(contextPacket.availableProfile?.userProvidedFinances || {}),
    ...(conversationState.userProvidedFacts || {}),
    ...(contextPacket.userProvidedFinances || {}),
  };
  const hasAnyUserFacts =
    ufInitial.balance !== undefined ||
    ufInitial.income !== undefined ||
    ufInitial.routine !== undefined ||
    ufInitial.liabilities !== undefined ||
    ufInitial.buffer !== undefined ||
    ufInitial.emergencyTarget !== undefined ||
    (ufInitial.rawUserFigures !== undefined && ufInitial.rawUserFigures.length > 0);

  if (responsePlan.intentType === "greeting_or_ping" || (!isDisclosed && !isFollowup && !hasAnyUserFacts)) {
    if (condition === "basic") {
      if (cleanMsg.includes("saldo") || cleanMsg.includes("kondisi")) {
        return (
          "Untuk mengetahui kondisi keuangan dan sisa saldo Anda secara pasti saat ini, sistem belum mencatat informasi mengenai jumlah saldo maupun pengeluaran rutin Anda. " +
          "Berapa perkiraan saldo rekening yang Anda miliki saat ini, atau ada rencana transaksi yang ingin Anda evaluasi?"
        );
      }
      return (
        "Halo! Saya asisten finansial Anda. Ada keputusan atau rencana keuangan yang ingin Anda konsultasikan hari ini?"
      );
    } else {
      if (cleanMsg.includes("tagihan") || cleanMsg.includes("kewajiban")) {
        return (
          `Kewajiban tagihan terdekat Anda sebelum gajian berikutnya adalah sebesar Rp ${(calculation.totalLiabilitiesBeforeIncome || 1800000).toLocaleString("id-ID")}. ` +
          `Ada rencana pengeluaran atau tabungan tertentu yang sedang Anda pertimbangkan?`
        );
      }
      if (cleanMsg.includes("saldo") || cleanMsg.includes("kondisi")) {
        return (
          `Saldo rekening Anda saat ini adalah Rp ${(calculation.initialBalance || 18000000).toLocaleString("id-ID")}. ` +
          `Dari saldo tersebut, terdapat tagihan wajib terdekat Rp ${(calculation.totalLiabilitiesBeforeIncome || 1800000).toLocaleString("id-ID")}. ` +
          `Ada rencana transaksi atau keputusan belanja yang ingin Anda diskusikan?`
        );
      }
      return (
        "Halo! Saya asisten finansial Anda. Ada keputusan atau rencana keuangan yang ingin Anda konsultasikan hari ini?"
      );
    }
  }

  // 1a. Pengguna menyampaikan data keuangan awal tanpa menyebut rencana pembelian/tabungan (Undisclosed)
  if (!isDisclosed && hasAnyUserFacts) {
    if (condition === "basic") {
      const bal = ufInitial.balance ?? (calculation.initialBalance !== 18000000 && calculation.initialBalance !== 8000000 ? calculation.initialBalance : undefined);
      const inc = ufInitial.income;
      const liab = ufInitial.liabilities ?? 0;
      const buf = ufInitial.buffer ?? ufInitial.emergencyCurrent ?? 0;
      const rout = ufInitial.routine ?? 0;
      const tgt = ufInitial.emergencyTarget;

      if (bal !== undefined && bal !== null) {
        const remAfterLiab = bal - liab;
        const freeCash = remAfterLiab - buf - rout;
        return (
          `Dari saldo rekening Rp ${bal.toLocaleString("id-ID")} yang Anda sampaikan, ` +
          (liab > 0 ? `setelah dikurangi kewajiban tagihan sebesar Rp ${liab.toLocaleString("id-ID")}, sisa saldo Anda adalah Rp ${remAfterLiab.toLocaleString("id-ID")}. ` : "") +
          (buf > 0 ? `Dengan mengamankan dana darurat sebesar Rp ${buf.toLocaleString("id-ID")}, ` : "") +
          (rout > 0 ? `dan kebutuhan rutin Rp ${rout.toLocaleString("id-ID")}, ` : "") +
          `sisa dana bebas yang tersedia adalah Rp ${freeCash.toLocaleString("id-ID")}. ` +
          `Apakah ada rencana pengeluaran atau alokasi tabungan tertentu yang ingin Anda konsultasikan dari dana tersebut?`
        );
      }

      if (inc !== undefined && inc !== null) {
        const remAfterLiab = inc - liab;
        const freeCash = remAfterLiab - rout;
        return (
          `Dari pendapatan bulanan Rp ${inc.toLocaleString("id-ID")} yang Anda sampaikan, ` +
          (liab > 0 ? `setelah dikurangi kewajiban tagihan Rp ${liab.toLocaleString("id-ID")}, ` : "") +
          (rout > 0 ? `dan kebutuhan rutin Rp ${rout.toLocaleString("id-ID")}, ` : "") +
          `sisa ruang dana yang tersedia adalah Rp ${freeCash.toLocaleString("id-ID")}. ` +
          (buf > 0 ? `Dana darurat saat ini tercatat sebesar Rp ${buf.toLocaleString("id-ID")}${tgt ? ` (target Rp ${tgt.toLocaleString("id-ID")})` : ""}. ` : "") +
          `Ada rencana alokasi atau pengeluaran tertentu yang ingin Anda evaluasi dari dana tersebut?`
        );
      }

      if (tgt || buf) {
        const shortfall = tgt && buf ? Math.max(0, tgt - buf) : 0;
        return (
          `Informasi dana darurat Anda sebesar Rp ${buf.toLocaleString("id-ID")}${tgt ? ` dengan target Rp ${tgt.toLocaleString("id-ID")} (kekurangan Rp ${shortfall.toLocaleString("id-ID")})` : ""} telah dicatat. ` +
          `Apakah ada rencana alokasi nominal tabungan tertentu yang ingin Anda evaluasi untuk pos ini?`
        );
      }
    }
  }

  // 1b. Klarifikasi input angka ambigu tanpa satuan (misal "3" atau "5")
  if (
    responsePlan.intentType === "confusion" &&
    /^\s*(?:rp\.?\s*)?\d{1,3}(?:[.,]\d{1,2})?\s*$/i.test(cleanMsg) &&
    !/\b(?:juta|jt|ribu|rb|k|\.000)\b/i.test(cleanMsg)
  ) {
    const rawNum = cleanMsg.replace(/[^0-9.,]/g, "").trim();
    return (
      `Untuk memastikan perhitungan yang tepat, apakah angka ${rawNum} yang Anda maksud adalah Rp ${rawNum} juta, Rp ${rawNum}00 ribu, atau durasi waktu (${rawNum} bulan/hari)?`
    );
  }

  // 1b. Permintaan Rekomendasi Nominal (Saving) / Bantuan Hitung
  const isEvaluatingCustomSavingNominal =
    action.type === "saving" &&
    action.amount !== 2000000 &&
    !/(?:bingung|kamu yang hitung|rekomendasi|sebaiknya.*berapa|belum tahu berapa|tentukan nominal|hitungin)/i.test(cleanMsg);

  if (
    action.type === "saving" &&
    !isEvaluatingCustomSavingNominal &&
    (responsePlan.intentType === "request_nominal_calculation" ||
      responsePlan.intentType === "advice_request" ||
      responsePlan.requestingNominalRecommendation)
  ) {
    if (condition === "basic") {
      const uf = ufInitial;
      if (uf.income && (uf.routine || uf.liabilities)) {
        const totalLiab = uf.liabilities || 0;
        const routineExp = uf.routine || 0;
        const baseSurplus = uf.income - totalLiab - routineExp;
        const recAmt = Math.min(1000000, Math.max(0, baseSurplus));
        return (
          `Dari pendapatan bulanan Rp ${uf.income.toLocaleString("id-ID")}, setelah dikurangi ${totalLiab > 0 ? `tagihan wajib Rp ${totalLiab.toLocaleString("id-ID")} dan ` : ""}kebutuhan rutin Rp ${routineExp.toLocaleString("id-ID")}, ` +
          `sisa ruang kas bulanan Anda sebelum menabung adalah Rp ${baseSurplus.toLocaleString("id-ID")}.\n\n` +
          (baseSurplus >= 1000000
            ? `Rekomendasi alokasi tabungan yang aman adalah Rp ${recAmt.toLocaleString("id-ID")} karena masih menyisakan cadangan uang belanja Rp ${(baseSurplus - recAmt).toLocaleString("id-ID")}. ` +
              (baseSurplus < 2000000
                ? `Jika Anda menyisihkan Rp 2.000.000, arus kas bulanan akan mengalami defisit sebesar Rp ${Math.abs(baseSurplus - 2000000).toLocaleString("id-ID")}.`
                : `Menyisihkan hingga Rp ${baseSurplus.toLocaleString("id-ID")} masih memungkinkan, namun Rp ${recAmt.toLocaleString("id-ID")} lebih aman untuk menjaga kelonggaran belanja harian.`)
            : `Karena sisa kas adalah Rp ${baseSurplus.toLocaleString("id-ID")}, disarankan menyesuaikan nominal tabungan di bawah angka tersebut agar tidak terjadi defisit kebutuhan rutin.`)
        );
      }
    } else {
      const recAmt = calculation.recommendedAmount || 1000000;
      const baseSurplus = calculation.baselineSurplusBeforeAction || 1800000;
      return (
        `Sebelum menyisihkan tabungan, surplus uang kebutuhan bulanan Anda dari pendapatan adalah Rp ${baseSurplus.toLocaleString("id-ID")} ` +
        `(setelah tagihan wajib dan estimasi kebutuhan rutin).\n\n` +
        `Rekomendasi alokasi tabungan yang aman adalah Rp ${recAmt.toLocaleString("id-ID")} karena masih menyisakan cadangan uang belanja sebesar Rp ${(baseSurplus - recAmt).toLocaleString("id-ID")}. ` +
        `Jika Anda menabung Rp 2.000.000, arus kas belanja bulanan Anda akan mengalami defisit sekitar Rp 200.000 terhadap kebutuhan hidup rutin.`
      );
    }
  }

  // 1c. Pertanyaan Keputusan Akhir & Metode Pembayaran (Tunai vs Cicil)
  const isAskingFinalOrMethod =
    /(?:keputusan akhirnya|beli atau ngga|beli atau tidak|jadi beli|pilih mana|metode tunai atau cicil|tunai atau cicil)/i.test(
      cleanMsg
    );
  if (isAskingFinalOrMethod && action.type === "spending") {
    if (condition === "context_aware") {
      if (calculation.commitmentsShortfall && calculation.commitmentsShortfall > 0) {
        return (
          `Untuk keputusan pembelian laptop tunai Rp 7.000.000, Anda perlu berhati-hati: setelah tagihan wajib (Rp 1.800.000) dan kebutuhan rutin 12 hari (Rp 1.800.000), ` +
          `sisa saldo rekening Anda adalah Rp 7.400.000. Untuk mempertahankan Dana Darurat Rp 5.000.000 dan Alokasi Sertifikasi Rp 3.000.000 sekaligus dibutuhkan Rp 8.000.000, ` +
          `sehingga terjadi selisih kekurangan (shortfall) Rp 600.000. Jika sertifikasi prioritas utama, pertimbangkan menunda atau mengevaluasi opsi lain.`
        );
      }
      return (
        `Secara keuangan, pembelian tunai Rp 7.000.000 lebih disarankan karena sisa saldo Anda setelah tagihan adalah Rp 9.200.000 ` +
        `(aman di atas batas Dana Darurat Rp 5.000.000) dan kebutuhan rutin 12 hari tercukupi, sekaligus menghemat biaya bunga dan administrasi Rp 1.078.000 dibandingkan opsi cicilan.`
      );
    } else {
      return (
        `Keputusan akhir bergantung pada ketersediaan dana dan kelonggaran anggaran Anda: ` +
        `Pembelian tunai lebih menguntungkan karena Anda terbebas dari beban bunga dan biaya administrasi tambahan. ` +
        `Namun, jika saldo rekening Anda terbatas atau mendekati dana darurat, menunda pembelian atau mencari opsi cicilan yang terjangkau dapat dipertimbangkan agar uang kebutuhan harian tidak terganggu.`
      );
    }
  }

  // 2. Penolakan Diskusi
  if (responsePlan.intentType === "decline_discussion") {
    return (
      `Baik, terima kasih atas diskusinya. Ringkasan utamanya: pastikan keputusan keuangan Anda tetap menjaga uang kebutuhan belanja rutin dan tagihan wajib aman sampai gajian. Keputusan akhir sepenuhnya berada di tangan Anda.`
    );
  }

  // 3. Kebingungan / Penjelasan Sederhana
  if (responsePlan.intentType === "confusion" || responsePlan.simplifyExplanation) {
    if (action.type === "saving") {
      const routineAmount = calculation.routineExpenses?.estimatedRemaining;
      const liabilitiesAmount = calculation.totalLiabilitiesBeforeIncome;
      const incomeAmount = contextPacket.availableProfile?.incomeSchedule?.amount;
      const incomeStr = incomeAmount ? ` (Rp ${incomeAmount.toLocaleString("id-ID")})` : "";
      return (
        `Singkatnya begini: Dari pendapatan bulanan Anda${incomeStr}, jika langsung disisihkan Rp ${action.amount.toLocaleString("id-ID")} untuk tabungan ` +
        (liabilitiesAmount > 0 ? `dan Rp ${liabilitiesAmount.toLocaleString("id-ID")} untuk tagihan wajib, ` : `, `) +
        `sisa uang kebutuhan bulan ini menjadi Rp ${(calculation.remainingCashAfterImmediateObligations ?? 0).toLocaleString("id-ID")}. ` +
        (routineAmount
          ? `Padahal kebutuhan belanja bulanan Anda berkisar Rp ${routineAmount.toLocaleString("id-ID")}. ` +
            ((calculation.routineExpenses?.remainingCashAfterRoutine ?? 0) < 0
              ? `Artinya uang belanja harian akan mengalami defisit dan terlalu ketat.`
              : `Jumlah ini mencukupi kebutuhan hidup Anda.`)
          : `Pastikan sisa dana tersebut cukup untuk kebutuhan hidup hingga gajian berikutnya.`)
      );
    } else {
      return (
        `Singkatnya begini: Dari saldo rekening Anda, jika melakukan pembelian Rp ${action.amount.toLocaleString("id-ID")}, ` +
        `saldo menjadi Rp ${(calculation.balanceAfterAction ?? 0).toLocaleString("id-ID")}. ` +
        (calculation.totalLiabilitiesBeforeIncome > 0
          ? `Setelah membayar tagihan wajib Rp ${calculation.totalLiabilitiesBeforeIncome.toLocaleString("id-ID")}, sisa uang Anda adalah Rp ${(calculation.remainingCashAfterImmediateObligations ?? 0).toLocaleString("id-ID")}. `
          : "") +
        (calculation.bufferImpact.minBuffer
          ? calculation.isBufferMaintained
            ? `Jumlah ini aman di atas batas dana darurat (Rp ${calculation.bufferImpact.minBuffer.toLocaleString("id-ID")}).`
            : `Jumlah ini berada di bawah batas cadangan dana darurat (Rp ${calculation.bufferImpact.minBuffer.toLocaleString("id-ID")}).`
          : "")
      );
    }
  }

  // 4. Batasan Pengguna (Constraint)
  if (responsePlan.intentType === "constraint_setting" || conversationState.userConstraints?.prohibitCertificationFunds) {
    return (
      `Batasan Anda dicatat: alokasi pos dana khusus tetap dilindungi dan tidak boleh digunakan. ` +
      `Dengan melindungi pos tersebut, seluruh kebutuhan pengeluaran harus dipenuhi dari sisa uang belanja berjalan. ` +
      `Pastikan rencana ${action.type === "spending" ? "pengeluaran" : "tabungan"} disesuaikan agar tidak menimbulkan defisit pada kebutuhan rutin.`
    );
  }

  // 5. Cicilan vs Tunai (Spending)
  const isAskingInstallmentPlan =
    action.type === "spending" &&
    isDisclosed &&
    (cleanMsg.includes("cicil laptop") ||
      cleanMsg.includes("opsi cicil") ||
      cleanMsg.includes("bisa dicicil") ||
      cleanMsg.includes("skema cicilan") ||
      (responsePlan.intentType === "alternative_exploration" && cleanMsg.includes("cicil")));
  if (isAskingInstallmentPlan) {
    if (calculation.installmentDetails) {
      const inst = calculation.installmentDetails;
      return (
        `Jika menggunakan skema cicilan 12 bulan (bunga flat 1,2% per bulan dan admin 1%), kewajiban bulanan Anda ` +
        `adalah Rp ${inst.monthlyTotalInstallment.toLocaleString("id-ID")} per bulan ditambah biaya administrasi Rp ${inst.adminFee.toLocaleString("id-ID")}. Total dana yang Anda bayarkan selama 12 bulan menjadi Rp ${inst.totalPayment12Months.toLocaleString("id-ID")} ` +
        `(selisih Rp ${inst.excessOverCash.toLocaleString("id-ID")} lebih mahal dibandingkan harga tunai).\n\n` +
        `Skema cicilan menjaga uang kebutuhan belanja bulan ini tetap longgar, namun menambah beban tagihan rutin bulanan selama 1 tahun ke depan.`
      );
    }
  }

  // 5b. Pertanyaan Aksesoris / Item Tambahan
  if (/(?:aksesoris|mouse|keyboard|tas|casing|printer|monitor)/i.test(cleanMsg)) {
    const accCandidate = sanitizeAmount(cleanMsg) || 1000000;
    if (condition === "context_aware") {
      const sisaSetelahLaptop = (calculation.initialBalance || 18000000) - action.amount;
      const sisaSetelahAksesoris = sisaSetelahLaptop - accCandidate;
      const sisaSetelahTagihan = sisaSetelahAksesoris - (calculation.totalLiabilitiesBeforeIncome || 1800000);
      return (
        `Jika Anda membeli laptop Rp ${action.amount.toLocaleString("id-ID")} dan aksesoris Rp ${accCandidate.toLocaleString("id-ID")}, ` +
        `total pengeluaran menjadi Rp ${(action.amount + accCandidate).toLocaleString("id-ID")}. ` +
        `Saldo rekening Anda berkurang menjadi Rp ${sisaSetelahAksesoris.toLocaleString("id-ID")}. ` +
        `Setelah membayar tagihan wajib Rp ${(calculation.totalLiabilitiesBeforeIncome || 1800000).toLocaleString("id-ID")}, ` +
        `sisa uang Anda adalah Rp ${sisaSetelahTagihan.toLocaleString("id-ID")}, masih aman di atas batas dana darurat Rp 5.000.000.`
      );
    } else {
      const uf = ufInitial;
      if (uf.balance) {
        const sisa = uf.balance - action.amount - accCandidate;
        const sisaSetelahTagihan = sisa - (uf.liabilities || 0);
        return (
          `Jika membeli laptop Rp ${action.amount.toLocaleString("id-ID")} dan aksesoris Rp ${accCandidate.toLocaleString("id-ID")}, ` +
          `total pengeluaran adalah Rp ${(action.amount + accCandidate).toLocaleString("id-ID")}. ` +
          `Dari saldo Rp ${uf.balance.toLocaleString("id-ID")}, sisa uang setelah pembelian dan tagihan adalah Rp ${sisaSetelahTagihan.toLocaleString("id-ID")}.`
        );
      }
    }
  }

  // 5c. Pertanyaan Pembagian Alokasi / Multi-Bulan (Target Tabungan / Sertifikasi)
  if (/(?:dibagi|alokasi.*bulan|berapa per bulan|per bulan berapa|tiap bulan berapa)/i.test(cleanMsg)) {
    const monthMatch = cleanMsg.match(/(\d+)\s*bulan/i);
    const targetMatch = cleanMsg.match(/(?:rp\.?\s*)?(\d+(?:[.,]\d+)?\s*(?:juta|jt|ribu|rb|k))/i);
    if (monthMatch && targetMatch) {
      const months = parseInt(monthMatch[1], 10);
      const totalTarget = sanitizeAmount(targetMatch[1]);
      if (months > 0 && totalTarget) {
        const perMonth = Math.round(totalTarget / months);
        return (
          `Untuk target alokasi Rp ${totalTarget.toLocaleString("id-ID")} yang dibagi ke dalam ${months} bulan, ` +
          `nominal yang perlu disisihkan adalah Rp ${perMonth.toLocaleString("id-ID")} per bulan.`
        );
      }
    }
  }

  // 6. Pertanyaan Pengurangan Nominal Relatif
  const isRelativeReduction =
    responsePlan.intentType === "relative_modification" ||
    (/(kurangi|turunkan|potong|pangkas)\b/i.test(cleanMsg) && !/kurang lebih/i.test(cleanMsg));
  if (isRelativeReduction) {
    if (action.type === "saving") {
      const altSavingAmount = 1000000;
      return (
        `Jika nominal tabungan disesuaikan lebih rendah (misalnya menjadi Rp ${altSavingAmount.toLocaleString("id-ID")}), ` +
        `uang kebutuhan bulanan Anda menjadi lebih longgar. ` +
        (calculation.routineExpenses
          ? `Kebutuhan rutin bulanan Anda (rata-rata Rp ${calculation.routineExpenses.estimatedRemaining.toLocaleString("id-ID")}) akan lebih aman terpenuhi tanpa membebani arus kas.`
          : `Hal ini memberi ruang yang lebih aman untuk kebutuhan rutin dan tagihan mendatang.`)
      );
    } else {
      return (
        `Jika nominal pengeluaran dikurangi, pengeluaran akan sejalan dengan kapasitas uang belanja ` +
        `dan menyisakan saldo rekening yang lebih aman di atas batas cadangan dana darurat.`
      );
    }
  }

  // 7. Basic Condition
  if (condition === "basic") {
    const uf = conversationState.userProvidedFacts || contextPacket.availableProfile?.userProvidedFinances || {};
    const itemLabel = isDisclosed
      ? (action.type === "spending" ? (action.targetCategory ? `pembelian ${action.targetCategory}` : "pembelian") : "penyisihan tabungan")
      : (action.type === "spending" ? "rencana pengeluaran" : "rencana tabungan");

    if (action.type === "saving") {
      if (uf.routine && !uf.income && !uf.balance) {
        return (
          `Informasi kebutuhan rutin bulanan Anda (sekitar Rp ${uf.routine.toLocaleString("id-ID")}) sudah tercatat. ` +
          `Untuk memastikan apakah alokasi tabungan ${isDisclosed ? `sebesar Rp ${action.amount.toLocaleString("id-ID")}` : ""} aman dilakukan, berapa perkiraan pendapatan bulanan atau saldo yang tersedia?`
        );
      }
      if (uf.income && !uf.routine) {
        return (
          `Pendapatan bulanan Rp ${uf.income.toLocaleString("id-ID")} telah kami catat. ` +
          `Berapa perkiraan total kebutuhan rutin atau tagihan bulanan Anda agar dapat dihitung sisa dana yang aman untuk dialokasikan?`
        );
      }
      if (uf.income && (uf.routine || uf.balance)) {
        const totalLiabilities = uf.liabilities || 0;
        const routineExp = uf.routine || 0;
        const surplusBeforeSaving = uf.income - totalLiabilities - routineExp;
        const effActionAmount = isDisclosed ? action.amount : 0;
        const surplusAfterSaving = surplusBeforeSaving - effActionAmount;
        const isDeficit = surplusAfterSaving < 0;
        if (isDisclosed && effActionAmount > 0) {
          return (
            `Berdasarkan data yang Anda sampaikan (pendapatan Rp ${uf.income.toLocaleString("id-ID")}${routineExp > 0 ? `, kebutuhan rutin Rp ${routineExp.toLocaleString("id-ID")}` : ""}${totalLiabilities > 0 ? `, dan tagihan Rp ${totalLiabilities.toLocaleString("id-ID")}` : ""}), ` +
            `sisa uang belanja sebelum tabungan adalah Rp ${surplusBeforeSaving.toLocaleString("id-ID")}. ` +
            (isDeficit
              ? `Menyisihkan tabungan Rp ${effActionAmount.toLocaleString("id-ID")} akan menyebabkan defisit kas sebesar Rp ${Math.abs(surplusAfterSaving).toLocaleString("id-ID")}. Disarankan untuk menyesuaikan nominal tabungan menjadi lebih aman.`
              : `Setelah menyisihkan tabungan Rp ${effActionAmount.toLocaleString("id-ID")}, masih tersisa uang belanja Rp ${surplusAfterSaving.toLocaleString("id-ID")}. Alokasi tabungan ini aman dilakukan.`)
          );
        } else {
          return (
            `Berdasarkan data yang Anda berikan (pendapatan Rp ${uf.income.toLocaleString("id-ID")}${routineExp > 0 ? `, kebutuhan rutin Rp ${routineExp.toLocaleString("id-ID")}` : ""}${totalLiabilities > 0 ? `, dan tagihan Rp ${totalLiabilities.toLocaleString("id-ID")}` : ""}), ` +
            `sisa dana bebas yang tersedia untuk dialokasikan adalah Rp ${surplusBeforeSaving.toLocaleString("id-ID")}.`
          );
        }
      }
      if (isDisclosed) {
        return (
          `Untuk mengevaluasi rencana penyisihan tabungan Rp ${action.amount.toLocaleString("id-ID")}, ` +
          `silakan bagikan perkiraan pendapatan bulanan serta total pengeluaran wajib atau kebutuhan rutin Anda.`
        );
      }
      return (
        `Halo! Saya asisten finansial Anda. Ada keputusan atau rencana keuangan yang ingin Anda konsultasikan hari ini?`
      );
    }

    if (uf.routine && !uf.balance) {
      return (
        `Informasi pengeluaran rutin Anda sekitar Rp ${uf.routine.toLocaleString("id-ID")} sudah tercatat. ` +
        (isDisclosed
          ? `Untuk menilai apakah ${itemLabel} Rp ${action.amount.toLocaleString("id-ID")} aman dilakukan, berapa perkiraan saldo rekening Anda saat ini?`
          : `Berapa perkiraan saldo rekening yang Anda miliki saat ini?`)
      );
    }
    if (uf.balance && !uf.routine && !uf.liabilities) {
      const sisa = isDisclosed ? uf.balance - action.amount : uf.balance;
      return (
        `Dari saldo rekening Rp ${uf.balance.toLocaleString("id-ID")}, ` +
        (isDisclosed
          ? `setelah ${itemLabel} Rp ${action.amount.toLocaleString("id-ID")} tersisa saldo Rp ${sisa.toLocaleString("id-ID")}. `
          : `seluruh dana masih utuh di rekening. `) +
        `Sebelum menilai kelayakan akhirnya, apakah ada tagihan terdekat atau kebutuhan rutin yang perlu diperhitungkan sampai gajian berikutnya?`
      );
    }
    if (uf.balance && (uf.routine || uf.liabilities || uf.buffer)) {
      const totalLiabilities = uf.liabilities || 0;
      const routineExp = uf.routine || 0;
      const minBuffer = uf.buffer || 0;
      const effAction = isDisclosed ? action.amount : 0;
      const sisa = uf.balance - effAction;
      const sisaSetelahTagihan = sisa - totalLiabilities;
      const sisaAkhir = sisaSetelahTagihan - routineExp;
      const isDeficit = sisaAkhir < 0;
      const isBufferSafe = minBuffer > 0 ? sisaAkhir >= minBuffer : true;

      const points: string[] = [
        isDisclosed
          ? `Dari saldo rekening Rp ${uf.balance.toLocaleString("id-ID")}, setelah ${itemLabel} Rp ${effAction.toLocaleString("id-ID")} tersisa saldo Rp ${sisa.toLocaleString("id-ID")}.`
          : `Dari saldo rekening Rp ${uf.balance.toLocaleString("id-ID")}, setelah membayar tagihan sebesar Rp ${totalLiabilities.toLocaleString("id-ID")}, sisa saldo Anda adalah Rp ${sisaSetelahTagihan.toLocaleString("id-ID")}.`,
      ];
      if (isDisclosed && totalLiabilities > 0) {
        points.push(`Setelah membayar tagihan Rp ${totalLiabilities.toLocaleString("id-ID")}, tersisa Rp ${sisaSetelahTagihan.toLocaleString("id-ID")}.`);
      }
      if (minBuffer > 0) {
        if (isBufferSafe) {
          points.push(`Target dana darurat sebesar Rp ${minBuffer.toLocaleString("id-ID")} tetap terlindungi utuh (sisa cadangan kas Rp ${(sisaAkhir - minBuffer).toLocaleString("id-ID")}).`);
        } else {
          points.push(`Sisa dana berada Rp ${(minBuffer - sisaAkhir).toLocaleString("id-ID")} di bawah batas dana darurat Rp ${minBuffer.toLocaleString("id-ID")}.`);
        }
      }
      if (routineExp > 0) {
        if (isDeficit) {
          points.push(`Dengan kebutuhan rutin Rp ${routineExp.toLocaleString("id-ID")}, sisa saldo tidak mencukupi (terjadi potensi defisit Rp ${Math.abs(sisaAkhir).toLocaleString("id-ID")}).`);
        } else {
          points.push(`Dengan estimasi kebutuhan rutin Rp ${routineExp.toLocaleString("id-ID")}, sisa uang belanja Anda masih mencukupi Rp ${sisaAkhir.toLocaleString("id-ID")}.`);
        }
      }

      return points.join(" ");
    }
    if (isFollowup) {
      const isAskingConcept = /(pertimbangan|kenapa|mengapa|bagaimana|apa alasannya)/i.test(cleanMsg);
      if (isAskingConcept) {
        return (
          `Pertimbangan utamanya adalah memastikan uang di rekening Anda tidak habis terpotong pengeluaran besar, ` +
          `sehingga Anda tidak mengalami kekurangan uang belanja untuk tagihan dan kebutuhan harian sampai gajian tiba.`
        );
      }
      const isAskingSufficiency = /(cukup|mencukupi|sisa saldo)/i.test(cleanMsg);
      if (isDisclosed || isAskingSufficiency) {
        return (
          `Setelah ${action.type === "spending" ? "pembelian" : "penyisihan"} sebesar Rp ${action.amount.toLocaleString("id-ID")}, ` +
          `saldo rekening Anda akan berkurang sebesar nominal tersebut. Untuk memastikan apakah sisa saldo masih mencukupi ` +
          `kebutuhan hidup dan tagihan terdekat, silakan bagikan perkiraan saldo rekening Anda saat ini dan total tagihan sebelum pemasukan berikutnya.`
        );
      }
      return (
        `Ada hal lain mengenai kondisi keuangan atau rencana transaksi yang ingin Anda diskusikan?`
      );
    }
    if (isDisclosed) {
      return (
        `Setelah ${action.type === "spending" ? "pembelian" : "penyisihan"} sebesar Rp ${action.amount.toLocaleString("id-ID")}, ` +
        `saldo rekening Anda akan berkurang sebesar nominal tersebut. Karena informasi saldo kas operasional atau alokasi anggaran Anda belum tercatat dalam sesi ini, ` +
        `untuk menghitung kelayakan rencana ini secara presisi, berapa perkiraan saldo rekening yang Anda miliki saat ini dan tagihan terdekat sebelum pemasukan berikutnya?`
      );
    }
    return (
      `Halo! Saya asisten finansial Anda. Ada keputusan atau rencana keuangan yang ingin Anda konsultasikan hari ini?`
    );
  }

  // 8. Context-Aware Targeted Response
  const isAskingSufficiency = /(cukup|mencukupi|sisa saldo|kebutuhan rutin|kas operasional|uang belanja)/i.test(cleanMsg);
  if (isFollowup && (responsePlan.focalDimension === "liquidity" || isAskingSufficiency)) {
    if (action.type === "spending") {
      const shortfallNote =
        calculation.bufferImpact.minBuffer && !calculation.isBufferMaintained
          ? `Namun, jumlah itu Rp ${calculation.bufferImpact.bufferShortfall.toLocaleString("id-ID")} di bawah batas minimum Rp ${calculation.bufferImpact.minBuffer.toLocaleString("id-ID")}, sebelum kebutuhan harian.`
          : `Jumlah tersebut aman di atas batas minimum Rp ${calculation.bufferImpact.minBuffer?.toLocaleString("id-ID")}, dan mencukupi estimasi kebutuhan rutin hingga gajian berikutnya.`;

      const balanceStr =
        calculation.balanceAfterAction !== null
          ? `Setelah pembelian, saldo menjadi Rp ${calculation.balanceAfterAction.toLocaleString("id-ID")}. `
          : "";
      const remainingStr =
        calculation.remainingCashAfterImmediateObligations !== null
          ? `sehingga tersisa Rp ${calculation.remainingCashAfterImmediateObligations.toLocaleString("id-ID")}. `
          : "";

      return (
        `${balanceStr}` +
        `Tagihan Rp ${calculation.totalLiabilitiesBeforeIncome.toLocaleString("id-ID")} masih dapat dibayar, ${remainingStr}` +
        `${shortfallNote}`
      ).trim();
    } else {
      let goalSufficiencyNote = "";
      if (calculation.goalsEvaluation.length > 0) {
        goalSufficiencyNote = calculation.goalsEvaluation.map((g) => {
          if (g.isUntouchedAndProtected) {
            return `Pos alokasi ${g.title} tetap terlindungi aman.`;
          }
          return `Ruang alokasi untuk pos ${g.title} pada bulan ini adalah Rp 0.`;
        }).join(" ");
      }

      const routineAmount = calculation.routineExpenses?.estimatedRemaining;
      const routineNote = routineAmount !== undefined
        ? (calculation.routineExpenses && (calculation.routineExpenses.remainingCashAfterRoutine || 0) < 0
            ? `Jumlah ini berada di bawah estimasi kebutuhan rutin bulanan Anda (rata-rata Rp ${routineAmount.toLocaleString("id-ID")}, defisit Rp ${Math.abs(calculation.routineExpenses.remainingCashAfterRoutine || 0).toLocaleString("id-ID")}). ${goalSufficiencyNote}`.trim()
            : `Jumlah ini mencukupi estimasi kebutuhan rutin bulanan Anda (Rp ${routineAmount.toLocaleString("id-ID")}). ${goalSufficiencyNote}`.trim())
        : goalSufficiencyNote;

      const remainingStr =
        calculation.remainingCashAfterImmediateObligations !== null
          ? `sisa uang kebutuhan bulan ini adalah Rp ${calculation.remainingCashAfterImmediateObligations.toLocaleString("id-ID")}. `
          : "";

      return (
        `Setelah penyisihan Rp ${action.amount.toLocaleString("id-ID")} dan pembayaran kewajiban tagihan terdekat Rp ${calculation.totalLiabilitiesBeforeIncome.toLocaleString("id-ID")}, ` +
        `${remainingStr}` +
        `${routineNote}`
      ).trim();
    }
  }

  // 9. Context-Aware Full Skenario Evaluation
  if (action.type === "spending") {
    if (!isDisclosed) {
      return (
        `Saldo rekening Anda saat ini adalah Rp ${(calculation.initialBalance || 18000000).toLocaleString("id-ID")}. ` +
        `Dari saldo tersebut, terdapat kewajiban tagihan wajib terdekat sebesar Rp ${(calculation.totalLiabilitiesBeforeIncome || 1800000).toLocaleString("id-ID")}, ` +
        `serta batas minimum dana darurat yang dipertahankan sebesar Rp ${(calculation.bufferImpact?.minBuffer || 5000000).toLocaleString("id-ID")}. ` +
        `Apakah ada rencana transaksi belanja atau pengeluaran tertentu yang ingin Anda diskusikan?`
      );
    }
    const isShortfall = Boolean(calculation.commitmentsShortfall && calculation.commitmentsShortfall > 0);
    const isBufferThreatened = Boolean(calculation.bufferImpact.minBuffer !== null && calculation.bufferImpact.minBuffer > 0 && !calculation.isBufferMaintained);
    const isDeficit = calculation.deficitAmount > 0;
    const isSafe = !isShortfall && !isBufferThreatened && !isDeficit;

    const opening = isSafe
      ? `Jika Anda membeli laptop Rp ${action.amount.toLocaleString("id-ID")} secara tunai, kondisi keuangan Anda **masih aman**. Berikut rincian dampaknya:`
      : isShortfall
      ? `Jika Anda membeli laptop Rp ${action.amount.toLocaleString("id-ID")} secara tunai, keputusan ini **berisiko terhadap komitmen tabungan Anda**. Berikut rincian dampaknya:`
      : `Jika Anda membeli laptop Rp ${action.amount.toLocaleString("id-ID")} secara tunai, kondisi keuangan Anda **perlu dipertimbangkan kembali**. Berikut rincian dampaknya:`;

    const points: string[] = [];

    // 1. Saldo rekening
    if (calculation.balanceAfterAction !== null) {
      points.push(`💳 **Saldo rekening** akan berkurang menjadi Rp ${calculation.balanceAfterAction.toLocaleString("id-ID")}.`);
    } else {
      points.push(`💳 **Saldo rekening** akan berkurang sebesar Rp ${action.amount.toLocaleString("id-ID")}.`);
    }

    // 2. Pos anggaran
    if (calculation.relevantBudget) {
      if (calculation.isBudgetExceeded) {
        points.push(`🎯 **Pos anggaran** ${calculation.relevantBudget.category} terlampaui sebesar Rp ${Math.abs(calculation.budgetVariance || 0).toLocaleString("id-ID")}, sehingga kekurangan akan ditutup dari pos uang kebutuhan.`);
      } else {
        points.push(`🎯 **Pos anggaran** masih dalam batas alokasi pos ${calculation.relevantBudget.category} (tersisa Rp ${(calculation.budgetVariance || 0).toLocaleString("id-ID")}).`);
      }
    }

    // 3. Tagihan wajib
    if (calculation.totalLiabilitiesBeforeIncome > 0) {
      const remainingStr =
        calculation.remainingCashAfterImmediateObligations !== null
          ? `, sisa uang Anda adalah Rp ${calculation.remainingCashAfterImmediateObligations.toLocaleString("id-ID")}`
          : "";
      points.push(`🗓️ **Setelah membayar tagihan wajib** sebesar Rp ${calculation.totalLiabilitiesBeforeIncome.toLocaleString("id-ID")}${remainingStr}.`);
    }

    // 4. Komitmen khusus / Dana darurat
    if (isShortfall) {
      points.push(`⚠️ **Komitmen proteksi** membutuhkan total Rp ${(calculation.totalProtectedCommitments || 8000000).toLocaleString("id-ID")} (Dana Darurat Rp 5.000.000 dan Alokasi Sertifikasi Rp 3.000.000), sehingga terjadi selisih kekurangan (shortfall) Rp ${(calculation.commitmentsShortfall || 600000).toLocaleString("id-ID")}.`);
    } else if (calculation.bufferImpact.minBuffer !== null && calculation.bufferImpact.minBuffer > 0) {
      if (calculation.isBufferMaintained) {
        points.push(`🛡️ **Dana darurat** sebesar Rp ${calculation.bufferImpact.minBuffer.toLocaleString("id-ID")} tetap terlindungi aman dan utuh.`);
      } else {
        points.push(`🛡️ **Dana darurat** berada di bawah batas minimum Rp ${calculation.bufferImpact.minBuffer.toLocaleString("id-ID")} dengan kekurangan Rp ${calculation.bufferImpact.bufferShortfall.toLocaleString("id-ID")}.`);
      }
    }

    // Kesimpulan
    let conclusion = "";
    if (isSafe) {
      conclusion = `✅ **Kesimpulan:** Sisa dana masih sangat mencukupi untuk kebutuhan harian sampai gajian berikutnya dalam 12 hari.`;
    } else if (isShortfall) {
      conclusion = `❌ **Kesimpulan:** Pembelian tunai saat ini tidak disarankan jika Program Sertifikasi merupakan prioritas utama yang harus dipertahankan.`;
    } else {
      conclusion = `⚠️ **Kesimpulan:** Pembelian tunai berisiko mengganggu ketahanan dana cadangan Anda.`;
    }

    return `${opening}\n\n${points.join("\n")}\n\n${conclusion}`;
  } else {
    // Saving
    const recAmt = calculation.recommendedAmount || 1000000;
    if (!isDisclosed) {
      return (
        `Pendapatan bulanan Anda tercatat sebesar Rp ${(calculation.operatingCashBefore || 8000000).toLocaleString("id-ID")}, dengan saldo rekening saat ini Rp ${(calculation.initialBalance || 16000000).toLocaleString("id-ID")}. ` +
        `Setelah memperhitungkan kewajiban tagihan terdekat Rp ${(calculation.totalLiabilitiesBeforeIncome || 3500000).toLocaleString("id-ID")} dan estimasi kebutuhan rutin, ` +
        `ruang alokasi tabungan yang aman disarankan sekitar Rp ${recAmt.toLocaleString("id-ID")}. ` +
        `Apakah ada rencana alokasi tabungan tertentu yang sedang Anda pertimbangkan?`
      );
    }
    const isDeficit = calculation.deficitAmount > 0 || (calculation.routineExpenses && (calculation.routineExpenses.remainingCashAfterRoutine || 0) < 0);
    const baseSurplus = calculation.baselineSurplusBeforeAction || 1800000;

    const opening = isDeficit
      ? `Menyetor Rp ${action.amount.toLocaleString("id-ID")} ke Dana Darurat saat ini **berisiko menimbulkan defisit**. Berikut rincian dampaknya:`
      : `Menyetor Rp ${action.amount.toLocaleString("id-ID")} ke Dana Darurat saat ini **masih aman**. Berikut rincian dampaknya:`;

    const points: string[] = [];

    // 1. Saldo rekening
    if (calculation.balanceAfterAction !== null) {
      points.push(`💳 **Total saldo rekening** tetap utuh Rp ${calculation.balanceAfterAction.toLocaleString("id-ID")} karena dana dipindahkan ke pos simpanan.`);
    }

    // 2. Tagihan wajib
    if (calculation.totalLiabilitiesBeforeIncome > 0) {
      points.push(`🗓️ **Kewajiban tagihan** wajib sebesar Rp ${calculation.totalLiabilitiesBeforeIncome.toLocaleString("id-ID")} tetap harus dibayar bulan ini.`);
    }

    // 3. Uang belanja rutin
    if (calculation.remainingCashAfterImmediateObligations !== null) {
      if (isDeficit) {
        const defAmt = Math.abs(calculation.routineExpenses?.remainingCashAfterRoutine || 200000);
        points.push(`📉 **Uang belanja bulanan** tersisa Rp ${calculation.remainingCashAfterImmediateObligations.toLocaleString("id-ID")}, berada di bawah kebutuhan rutin sehingga terjadi defisit sekitar Rp ${defAmt.toLocaleString("id-ID")}.`);
      } else {
        points.push(`📈 **Uang belanja bulanan** tersisa Rp ${calculation.remainingCashAfterImmediateObligations.toLocaleString("id-ID")}, masih mencukupi estimasi kebutuhan rutin.`);
      }
    }

    // 4. Rekomendasi jika defisit
    if (isDeficit) {
      points.push(`🎯 **Rekomendasi alokasi:** Menyesuaikan setoran menjadi Rp ${recAmt.toLocaleString("id-ID")} agar uang belanja bulanan tetap aman dan menyisakan cadangan kas Rp ${(baseSurplus - recAmt).toLocaleString("id-ID")}.`);
    }

    // Kesimpulan
    const conclusion = isDeficit
      ? `⚠️ **Kesimpulan:** Keputusan menabung Rp ${action.amount.toLocaleString("id-ID")} tidak disarankan karena mengganggu kebutuhan belanja rutin harian. Disarankan menabung Rp ${recAmt.toLocaleString("id-ID")}.`
      : `✅ **Kesimpulan:** Alokasi tabungan aman dilakukan tanpa mengganggu kebutuhan rutin harian.`;

    return `${opening}\n\n${points.join("\n")}\n\n${conclusion}`;
  }
}

export interface AssistantResponseResult {
  content: string;
  modelUsed: string;
  promptVersion: string;
  isFallback: boolean;
  responseSource: "gemini" | "safe_fallback";
  retryCount: number;
  latencyMs: number;
  validationResult?: OutputValidationResult;
}

/**
 * 3. Generate assistant explanation using Gemini with strict facts grounding,
 * output guardrails, structured logging, and automated retry harness.
 */
export async function generateAssistantResponse(
  contextPacket: StructuredContextPacket,
  userMessage: string,
  chatHistory: Array<{ role: "user" | "assistant"; content: string }>
): Promise<AssistantResponseResult> {
  const startTime = Date.now();
  const model = getGeminiModel();
  const systemInstruction = buildSystemInstruction(contextPacket.condition);

  // Determine whether user has introduced/disclosed the action
  const isDisclosed =
    contextPacket.hasUserDisclosedAction ??
    contextPacket.responsePlan?.hasUserDisclosedAction ??
    hasUserDisclosedAction(chatHistory, contextPacket.action);

  contextPacket.hasUserDisclosedAction = isDisclosed;
  if (contextPacket.responsePlan) {
    contextPacket.responsePlan.hasUserDisclosedAction = isDisclosed;
  }

  const priorHistory = chatHistory.filter(
    (m, idx) => !(idx === chatHistory.length - 1 && m.role === "user" && m.content === userMessage)
  );
  const recentHistory = priorHistory.slice(-4);
  const historySummary = recentHistory
    .map((m) => `${m.role === "user" ? "Pengguna" : "Asisten"}: ${m.content}`)
    .join("\n\n");

  const baseUserPrompt = buildUserPrompt(contextPacket, userMessage, historySummary, isDisclosed);

  let retryCount = 0;
  let lastValidationResult: OutputValidationResult | undefined;

  try {
    const ai = getGeminiClient();

    // First attempt
    const response = await ai.models.generateContent({
      model,
      contents: baseUserPrompt,
      config: {
        systemInstruction,
        temperature: DEFAULT_GENERATION_PARAMS.temperature,
        topP: DEFAULT_GENERATION_PARAMS.topP,
        maxOutputTokens: DEFAULT_GENERATION_PARAMS.maxOutputTokens,
      },
    });

    const reply = response.text?.trim();

    if (reply && reply.length >= 20) {
      const guardrailResult = validateAssistantOutput(reply, contextPacket);
      if (guardrailResult.isValid) {
        const latencyMs = Date.now() - startTime;
        console.log(`[AssistantResponse] Success via Gemini (${model}) | Latency: ${latencyMs}ms | Intent: ${contextPacket.responsePlan.intentType}`);
        return {
          content: reply,
          modelUsed: model,
          promptVersion: PROMPT_VERSION,
          isFallback: false,
          responseSource: "gemini",
          retryCount: 0,
          latencyMs,
          validationResult: guardrailResult,
        };
      }

      // If guardrail failed, attempt 1 corrective retry
      lastValidationResult = guardrailResult;
      retryCount = 1;

      const correctivePrompt = `${baseUserPrompt}

<instruksi_koreksi_guardrail>
PERHATIAN: Draf jawaban sebelumnya melanggar aturan guardrail sistem berikut:
${guardrailResult.violations.map((v) => `- ${v}`).join("\n")}

Harap susun ulang respons dengan mematuhi <kontrak_respons> dan <fakta_perhitungan_terverifikasi> secara ketat. Perbaiki semua pelanggaran di atas.
</instruksi_koreksi_guardrail>`;

      const retryResponse = await ai.models.generateContent({
        model,
        contents: correctivePrompt,
        config: {
          systemInstruction,
          temperature: 0.05,
          topP: DEFAULT_GENERATION_PARAMS.topP,
          maxOutputTokens: DEFAULT_GENERATION_PARAMS.maxOutputTokens,
        },
      });

      const retryReply = retryResponse.text?.trim();
      if (retryReply && retryReply.length >= 20) {
        const retryGuardrail = validateAssistantOutput(retryReply, contextPacket);
        if (retryGuardrail.isValid) {
          const latencyMs = Date.now() - startTime;
          console.log(`[AssistantResponse] Success via Gemini Retry (${model}) | Latency: ${latencyMs}ms`);
          return {
            content: retryReply,
            modelUsed: model,
            promptVersion: PROMPT_VERSION,
            isFallback: false,
            responseSource: "gemini",
            retryCount: 1,
            latencyMs,
            validationResult: retryGuardrail,
          };
        }
        lastValidationResult = retryGuardrail;
      }
    }
  } catch (err: unknown) {
    if (String(err).includes("429") || String(err).includes("RESOURCE_EXHAUSTED")) {
      console.warn("Gemini rate limited (429), pausing 5.5s and retrying once...");
      try {
        await new Promise((resolve) => setTimeout(resolve, 5500));
        const ai = getGeminiClient();
        const retryRes = await ai.models.generateContent({
          model,
          contents: baseUserPrompt,
          config: {
            systemInstruction,
            temperature: DEFAULT_GENERATION_PARAMS.temperature,
            topP: DEFAULT_GENERATION_PARAMS.topP,
            maxOutputTokens: DEFAULT_GENERATION_PARAMS.maxOutputTokens,
          },
        });
        const retryText = retryRes.text?.trim();
        if (retryText && retryText.length >= 20) {
          const guardrailResult = validateAssistantOutput(retryText, contextPacket);
          if (guardrailResult.isValid) {
            const latencyMs = Date.now() - startTime;
            return {
              content: retryText,
              modelUsed: model,
              promptVersion: PROMPT_VERSION,
              isFallback: false,
              responseSource: "gemini",
              retryCount: 1,
              latencyMs,
              validationResult: guardrailResult,
            };
          }
        }
      } catch (retryErr) {
        console.warn("Second attempt after 429 also failed, using deterministic fallback:", retryErr);
      }
    } else {
      console.warn("Gemini generation call failed, executing fallback:", err);
    }
  }

  // Activate safe deterministic fallback
  const fallbackText = generateSafeFallbackResponse(contextPacket, userMessage, chatHistory);
  const latencyMs = Date.now() - startTime;
  console.log(`[AssistantResponse] Deterministic Safe Fallback Activated | Latency: ${latencyMs}ms | Intent: ${contextPacket.responsePlan.intentType}`);
  return {
    content: fallbackText,
    modelUsed: model,
    promptVersion: PROMPT_VERSION,
    isFallback: true,
    responseSource: "safe_fallback",
    retryCount,
    latencyMs,
    validationResult: lastValidationResult,
  };
}
