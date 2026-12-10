import { describe, expect, it } from 'vitest';
import { canonicalizeAccessCode } from '../crypto';
import { passwordVariants } from '../routes/auth';

describe('canonicalizeAccessCode', () => {
  it('brings pasted spellings back to XXXX-XXXX-XXXX', () => {
    const want = 'KZC5-QNKT-8Y98';
    expect(canonicalizeAccessCode('KZC5-QNKT-8Y98')).toBe(want);
    expect(canonicalizeAccessCode('kzc5qnkt8y98')).toBe(want);
    expect(canonicalizeAccessCode('  KZC5 QNKT 8Y98\n')).toBe(want);
    expect(canonicalizeAccessCode('KZC5​-QNKT-8Y98')).toBe(want);
    expect(canonicalizeAccessCode('ＫＺＣ５-ＱＮＫＴ-８Ｙ９８')).toBe(want); // full-width letters
  });
  it('leaves other lengths without separators and never throws on empty input', () => {
    expect(canonicalizeAccessCode('ab-cd')).toBe('ABCD');
    expect(canonicalizeAccessCode('')).toBe('');
  });
});

describe('passwordVariants', () => {
  it('offers the cleaned spellings of a pasted staff password', () => {
    expect(passwordVariants('Abc123xyz ')).toContain('Abc123xyz');
    expect(passwordVariants('Abc123xyz\n')).toContain('Abc123xyz');
    expect(passwordVariants('​Abc123xyz﻿')).toContain('Abc123xyz');
  });
  it('covers NFC and NFD forms of accented passwords', () => {
    const nfd = 'Pa55wörd';
    expect(passwordVariants(nfd)).toContain('Pa55wörd');
    expect(passwordVariants('Pa55wörd')).toContain(nfd);
  });
  it('offers nothing when the secret is already clean', () => {
    expect(passwordVariants('Abc123xyz').filter((v) => v !== 'Abc123xyz')).toEqual([]);
  });
});
