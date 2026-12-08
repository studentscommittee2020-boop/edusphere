import { describe, expect, it } from "vitest";
import { parseExamFilename } from "../lib/examFilename";

describe("parseExamFilename", () => {
  it("detects an English final exam", () => {
    expect(parseExamFilename("final-exam-calculus-2024.pdf")).toEqual({
      title: "Final exam calculus 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "english",
    });
  });

  it("detects an English midterm", () => {
    expect(parseExamFilename("midterm physics 2023.pdf")).toEqual({
      title: "Midterm physics 2023",
      year: 2023,
      exam_type: "midterm",
      kind: "past_exam",
      track: "english",
    });
  });

  it("detects an English resit from a second session", () => {
    expect(
      parseExamFilename("second-session chemistry exam 2022.pdf"),
    ).toEqual({
      title: "Second session chemistry exam 2022",
      year: 2022,
      exam_type: "resit",
      kind: "past_exam",
      track: "english",
    });
  });

  it("detects an English mock exam", () => {
    expect(parseExamFilename("mock-exam biology 2024.pdf")).toEqual({
      title: "Mock exam biology 2024",
      year: 2024,
      exam_type: null,
      kind: "mock_exam",
      track: "english",
    });
  });

  it("detects a hyphenated English mid-term", () => {
    expect(parseExamFilename("mid-term-exam-2024.pdf")).toEqual({
      title: "Mid term exam 2024",
      year: 2024,
      exam_type: "midterm",
      kind: "past_exam",
      track: "english",
    });
  });

  it("detects a French final exam", () => {
    expect(
      parseExamFilename("examen-final-mathematiques-2023.pdf"),
    ).toEqual({
      title: "Examen final mathematiques 2023",
      year: 2023,
      exam_type: "final",
      kind: "past_exam",
      track: "french",
    });
  });

  it("detects a French partiel as a midterm", () => {
    expect(parseExamFilename("partiel-intra-chimie-2022.pdf")).toEqual({
      title: "Partiel intra chimie 2022",
      year: 2022,
      exam_type: "midterm",
      kind: "past_exam",
      track: "french",
    });
  });

  it("detects a French rattrapage as a resit", () => {
    expect(parseExamFilename("rattrapage-physique-2021.pdf")).toEqual({
      title: "Rattrapage physique 2021",
      year: 2021,
      exam_type: "resit",
      kind: "past_exam",
      track: "french",
    });
  });

  it("detects an accented French corrigé filename", () => {
    expect(parseExamFilename("corrigé-examen-final-2022.pdf")).toEqual({
      title: "Corrigé examen final 2022",
      year: 2022,
      exam_type: "final",
      kind: "past_exam",
      track: "french",
    });
  });

  it("detects a French examen blanc as a mock exam", () => {
    expect(parseExamFilename("examen-blanc-francais-2024.pdf")).toEqual({
      title: "Examen blanc francais 2024",
      year: 2024,
      exam_type: null,
      kind: "mock_exam",
      track: "french",
    });
  });

  it("detects a French résumé guide", () => {
    expect(parseExamFilename("résumé-cours-analyse-2023.pdf")).toEqual({
      title: "Résumé cours analyse 2023",
      year: 2023,
      exam_type: null,
      kind: "guide",
      track: "french",
    });
  });

  it("detects a French simulation as a mock exam with a final session", () => {
    expect(
      parseExamFilename("simulation-examen-final-2024.pdf"),
    ).toEqual({
      title: "Simulation examen final 2024",
      year: 2024,
      exam_type: "final",
      kind: "mock_exam",
      track: "french",
    });
  });

  it("detects a French 2eme session as a resit", () => {
    expect(parseExamFilename("2eme-session-physique-2020.pdf")).toEqual({
      title: "2eme session physique 2020",
      year: 2020,
      exam_type: "resit",
      kind: "past_exam",
      track: "french",
    });
  });

  it("detects an Arabic final exam", () => {
    expect(parseExamFilename("امتحان-نهائي-رياضيات-2024.pdf")).toEqual({
      title: "امتحان نهائي رياضيات 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "arabic",
    });
  });

  it("detects an Arabic midterm", () => {
    expect(parseExamFilename("امتحان-نصفي-فيزياء-2023.pdf")).toEqual({
      title: "امتحان نصفي فيزياء 2023",
      year: 2023,
      exam_type: "midterm",
      kind: "past_exam",
      track: "arabic",
    });
  });

  it("detects an Arabic resit", () => {
    expect(parseExamFilename("استدراك-كيمياء-2022.pdf")).toEqual({
      title: "استدراك كيمياء 2022",
      year: 2022,
      exam_type: "resit",
      kind: "past_exam",
      track: "arabic",
    });
  });

  it("detects an Arabic mock exam", () => {
    expect(parseExamFilename("امتحان-تجريبي-أحياء-2024.pdf")).toEqual({
      title: "امتحان تجريبي أحياء 2024",
      year: 2024,
      exam_type: null,
      kind: "mock_exam",
      track: "arabic",
    });
  });

  it("detects an Arabic summary and revision guide", () => {
    expect(parseExamFilename("ملخص-مراجعة-رياضيات-2024.pdf")).toEqual({
      title: "ملخص مراجعة رياضيات 2024",
      year: 2024,
      exam_type: null,
      kind: "guide",
      track: "arabic",
    });
  });

  it("detects an Arabic second session as a resit", () => {
    expect(parseExamFilename("الدورة-الثانية-فيزياء-2021.pdf")).toEqual({
      title: "الدورة الثانية فيزياء 2021",
      year: 2021,
      exam_type: "resit",
      kind: "past_exam",
      track: "arabic",
    });
  });

  it("uses the last year found in a filename", () => {
    expect(parseExamFilename("final-exam-2019-2024.pdf").year).toBe(2024);
  });

  it("returns null signals for plain lecture notes", () => {
    expect(parseExamFilename("lecture-notes.pdf")).toEqual({
      title: "Lecture notes",
      year: null,
      exam_type: null,
      kind: null,
      track: null,
    });
  });

  it("treats a year alone as a past exam with no track", () => {
    expect(parseExamFilename("calculus-2024.pdf")).toEqual({
      title: "Calculus 2024",
      year: 2024,
      exam_type: null,
      kind: "past_exam",
      track: null,
    });
  });

  it("does not treat the word exam alone as a past exam", () => {
    expect(parseExamFilename("exam.pdf")).toEqual({
      title: "Exam",
      year: null,
      exam_type: null,
      kind: null,
      track: "english",
    });
  });

  it("ignores years before 2000", () => {
    expect(parseExamFilename("exam-1999.pdf")).toEqual({
      title: "Exam 1999",
      year: null,
      exam_type: null,
      kind: null,
      track: "english",
    });
  });

  it("collapses repeated underscores and dashes in the title", () => {
    expect(parseExamFilename("__final--exam__calculus_2024__.pdf")).toEqual({
      title: "Final exam calculus 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "english",
    });
  });

  it("strips an uppercase PDF extension", () => {
    expect(parseExamFilename("FINAL-EXAM-2024.PDF")).toEqual({
      title: "FINAL EXAM 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "english",
    });
  });

  it("caps very long titles at 120 characters and capitalises the first letter", () => {
    const parsed = parseExamFilename(`a${"b".repeat(140)}.pdf`);
    expect(parsed.title).toHaveLength(120);
    expect(parsed.title.startsWith("A")).toBe(true);
  });

  it("does not switch to the Arabic track below three Arabic letters", () => {
    expect(parseExamFilename("اب exam 2024.pdf")).toEqual({
      title: "اب exam 2024",
      year: 2024,
      exam_type: null,
      kind: "past_exam",
      track: "english",
    });
  });

  it("returns empty and null signals for an empty filename", () => {
    expect(parseExamFilename("")).toEqual({
      title: "",
      year: null,
      exam_type: null,
      kind: null,
      track: null,
    });
  });

  it("detects an Arabic final exam written with vowel marks", () => {
    const parsed = parseExamFilename("امتحان-نَهَائِي-رياضيات-2024.pdf");
    expect(parsed.exam_type).toBe("final");
    expect(parsed.kind).toBe("past_exam");
    expect(parsed.track).toBe("arabic");
    expect(parsed.year).toBe(2024);
  });

  it("detects an Arabic final exam with a hamza alef and tatweel", () => {
    const parsed = parseExamFilename("إمتحان-نهــائي-2024.pdf");
    expect(parsed.exam_type).toBe("final");
    expect(parsed.track).toBe("arabic");
    expect(parsed.year).toBe(2024);
  });

  it("detects an Arabic second session spelled with heh instead of teh marbuta", () => {
    const parsed = parseExamFilename("دورة-ثانيه-فيزياء-2021.pdf");
    expect(parsed.exam_type).toBe("resit");
    expect(parsed.kind).toBe("past_exam");
    expect(parsed.track).toBe("arabic");
    expect(parsed.year).toBe(2021);
  });

  it("detects an accented French deuxième session as a resit", () => {
    const parsed = parseExamFilename("deuxième-session-physique-2020.pdf");
    expect(parsed.exam_type).toBe("resit");
    expect(parsed.kind).toBe("past_exam");
    expect(parsed.track).toBe("french");
    expect(parsed.year).toBe(2020);
  });

  it("detects a concatenated session2 resit filename", () => {
    const parsed = parseExamFilename("session2-physique-2020.pdf");
    expect(parsed.exam_type).toBe("resit");
    expect(parsed.year).toBe(2020);
  });

  it("does not treat the middle of another word as a midterm", () => {
    const parsed = parseExamFilename("middle-east-history-2024.pdf");
    expect(parsed.exam_type).toBeNull();
    expect(parsed.kind).toBe("past_exam");
    expect(parsed.year).toBe(2024);
  });

  it("parses a Windows path without leaking the folders into the title", () => {
    expect(parseExamFilename("C:\\exams\\final-exam-2024.pdf")).toEqual({
      title: "Final exam 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "english",
    });
  });

  it("parses a multi-dot filename and strips only the final extension", () => {
    expect(parseExamFilename("calculus.final.2024.pdf")).toEqual({
      title: "Calculus final 2024",
      year: 2024,
      exam_type: "final",
      kind: "past_exam",
      track: "english",
    });
  });

  it("caps titles by code point without splitting surrogate pairs", () => {
    const parsed = parseExamFilename(`${"😀".repeat(130)}.pdf`);
    expect(Array.from(parsed.title)).toHaveLength(120);
  });

  it("returns empty signals for a filename that is only an extension", () => {
    expect(parseExamFilename(".pdf")).toEqual({
      title: "",
      year: null,
      exam_type: null,
      kind: null,
      track: null,
    });
  });
});
