import { describe, expect, it } from 'vitest';
import {
  sanitizeUrl,
  validateEmail,
  validateFileSize,
  validateFileType,
  validatePassword,
  validatePasswordStrength,
} from '../security';

const file = (name: string, size = 1) => ({ name, size }) as File;

describe('sanitizeUrl', () => {
  it.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,<script>x</script>',
    'vbscript:msgbox',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'jav\r\nascript:alert(1)',
    '\u0001javascript:alert(1)',
    '\u0000 data:text/html,x',
  ])('blocks %j', (url) => {
    expect(sanitizeUrl(url)).toBe('');
  });

  it.each([
    ['https://example.com/a?b=c', 'https://example.com/a?b=c'],
    ['  /relative/path  ', '/relative/path'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
    ['https://example.com/javascript:x', 'https://example.com/javascript:x'],
  ])('keeps %j', (url, expected) => {
    expect(sanitizeUrl(url)).toBe(expected);
  });
});

describe('file validation', () => {
  it('allows listed extensions case-insensitively', () => {
    expect(validateFileType(file('Report.PDF'))).toBe(true);
    expect(validateFileType(file('archive.tar.gz'))).toBe(true);
    expect(validateFileType(file('setup.exe'))).toBe(false);
    expect(validateFileType(file('noextension'))).toBe(false);
  });

  it('caps size at 20GB', () => {
    expect(validateFileSize(file('a', 20 * 1024 ** 3))).toBe(true);
    expect(validateFileSize(file('a', 20 * 1024 ** 3 + 1))).toBe(false);
  });
});

describe('validateEmail / validatePassword', () => {
  it.each([
    ['a@b.co', true],
    ['first.last+tag@example.org', true],
    ['no-at.example.com', false],
    ['a@b', false],
    ['a b@c.d', false],
  ])('%s -> %s', (email, ok) => {
    expect(validateEmail(email)).toBe(ok);
  });

  it('requires 8 characters', () => {
    expect(validatePassword('1234567')).toBe(false);
    expect(validatePassword('12345678')).toBe(true);
  });
});

describe('validatePasswordStrength', () => {
  it.each([
    ['', 0, 'weak', false],
    ['abc', 0, 'weak', false],
    ['abcdefgh', 1, 'weak', false], // length + lower
    ['abcdefg1', 2, 'fair', false], // + number
    ['Abcdefg1', 3, 'good', true], // + upper
    ['Abcdefg1!', 4, 'strong', true], // all five
    ['abcdefghijk1', 3, 'good', false], // 3 reqs + length bonus
    ['Abcdefghijk1', 4, 'strong', true], // 4 reqs + length bonus
  ] as const)('%j -> score %i, %s, valid=%s', (pw, score, strength, valid) => {
    const r = validatePasswordStrength(pw);
    expect([r.score, r.strength, r.isValid]).toEqual([score, strength, valid]);
  });

  it('lists what is missing', () => {
    const r = validatePasswordStrength('abc');
    expect(r.feedback).toEqual([
      'At least 8 characters',
      'One uppercase letter',
      'One number',
      'One special character (!@#$%^&*...)',
    ]);
    expect(r.requirements).toEqual({
      minLength: false,
      hasUppercase: false,
      hasLowercase: true,
      hasNumber: false,
      hasSpecial: false,
    });
  });
});
