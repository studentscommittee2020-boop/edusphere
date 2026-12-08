import type { DocKind, ExamType, Track } from "@/types/portal";

export interface ParsedExamFilename {
  title: string;
  year: number | null;
  exam_type: ExamType | null;
  kind: DocKind | null;
  track: Track | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Search-only folding. The displayed title keeps the original characters.
//
// Latin accents and Arabic vowel/hamza marks are removed through NFKD.
// This matters for Arabic: U+0626 (ئ) decomposes to U+064A (ي) plus a
// combining hamza. Removing the combining mark after NFKD therefore turns
// نهائي into نهايي in the search string. The patterns below are folded by
// the same function, so the pattern and the haystack always agree.
//
// No \b word boundaries are used for Arabic terms. In JavaScript \b is
// ASCII-based: Arabic letters are non-word characters, so a pattern such as
// \bنهائي\b does not match نهائي between spaces. Distinctive Arabic terms
// are matched as substrings of the folded, separator-normalised name.
function foldForSearch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\./g, " ")
    .replace(/ـ/g, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/‌/g, "")
    .replace(/[آأإٱ]/g, "ا")
    .replace(/ئ/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ی/g, "ي")
    .replace(/\s+/g, " ")
    .trim();
}

function alternation(terms: readonly string[]): string {
  const folded = Array.from(
    new Set(terms.map((term) => foldForSearch(term)).filter(Boolean)),
  );
  return folded.map(escapeRegExp).join("|");
}

const RESIT_RE: RegExp = new RegExp(
  `(?:session\\s*2|${alternation([
    "resit",
    "rattrapage",
    "2nd",
    "second",
    "deuxième",
    "2eme",
    "استدراك",
    "دورة ثانية",
    "الدورة الثانية",
  ])})`,
);

const MIDTERM_RE: RegExp = new RegExp(
  `(?<![a-z])midterm|(?<![a-z])mid(?=\\s|$|\\d)|${alternation([
    "partiel",
    "intra",
    "نصفي",
    "نصف",
  ])}`,
);

const FINAL_RE: RegExp = new RegExp(
  alternation(["final", "finale", "examen final", "نهائي"]),
);

const MOCK_RE: RegExp = new RegExp(
  alternation(["mock", "blanc", "simulation", "تجريبي"]),
);

const GUIDE_RE: RegExp = new RegExp(
  alternation(["guide", "summary", "résumé", "ملخص", "مراجعة"]),
);

const FRENCH_TERM_RE: RegExp = new RegExp(
  alternation([
    "examen",
    "partiel",
    "rattrapage",
    "corrig",
    "cours",
    "finale",
    "deuxième",
    "2eme",
    "résumé",
    "blanc",
  ]),
);

const ENGLISH_TERM_RE: RegExp = new RegExp(
  alternation(["midterm", "final", "resit", "exam", "mock"]),
);

const LATIN_ACCENT =
  /[À-ÖØ-öø-ÿ]/;
const ARABIC_SCRIPT_RE = /\p{Script=Arabic}/u;
const LETTER_RE = /\p{L}/u;

function countArabicLetters(value: string): number {
  let count = 0;
  for (const ch of value) {
    if (ch === "‌") {
      continue;
    }
    if (ARABIC_SCRIPT_RE.test(ch) && LETTER_RE.test(ch)) {
      count += 1;
    }
  }
  return count;
}

function cleanTitle(baseName: string): string {
  const cleaned = baseName
    .replace(/[_-]+/g, " ")
    .replace(/\.+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "";
  }
  const capped = Array.from(cleaned).slice(0, 120).join("").trimEnd();
  if (!capped) {
    return "";
  }
  const first = Array.from(capped)[0] ?? "";
  if (!first) {
    return capped;
  }
  return first.toUpperCase() + capped.slice(first.length);
}

export function parseExamFilename(fileName: string): ParsedExamFilename {
  const segment = fileName.trim().split(/[\\/]/).pop() ?? "";
  const baseName = segment.replace(/\.[^./\\]*$/, "");

  const yearMatches = baseName.match(/20\d{2}/g);
  const yearCandidate =
    yearMatches && yearMatches.length > 0
      ? yearMatches[yearMatches.length - 1]
      : undefined;
  const parsedYear = yearCandidate ? Number(yearCandidate) : null;
  const year =
    parsedYear !== null &&
    Number.isInteger(parsedYear) &&
    parsedYear >= 2000 &&
    parsedYear <= 2100
      ? parsedYear
      : null;

  const normalized = foldForSearch(baseName);

  const exam_type: ExamType | null = RESIT_RE.test(normalized)
    ? "resit"
    : MIDTERM_RE.test(normalized)
      ? "midterm"
      : FINAL_RE.test(normalized)
        ? "final"
        : null;

  const kind: DocKind | null = MOCK_RE.test(normalized)
    ? "mock_exam"
    : GUIDE_RE.test(normalized)
      ? "guide"
      : exam_type !== null || year !== null
        ? "past_exam"
        : null;

  const arabicCount = countArabicLetters(baseName);
  const hasFrenchTerms =
    FRENCH_TERM_RE.test(normalized) || LATIN_ACCENT.test(baseName);

  const track: Track | null =
    arabicCount >= 3
      ? "arabic"
      : hasFrenchTerms
        ? "french"
        : ENGLISH_TERM_RE.test(normalized)
          ? "english"
          : null;

  return {
    title: cleanTitle(baseName),
    year,
    exam_type,
    kind,
    track,
  };
}
