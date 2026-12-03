import { describe, expect, it } from 'vitest';
import { sanitizeInput } from '../security';

describe('sanitizeInput', () => {
  it('leaves ordinary text alone', () => {
    expect(sanitizeInput('Quarterly report 2026')).toBe('Quarterly report 2026');
    expect(sanitizeInput('a.b@example.com')).toBe('a.b@example.com');
  });

  it('removes tags and leaves no angle brackets or quotes', () => {
    for (const payload of [
      '<script>alert(1)</script>',
      '<script>alert(1)</script >',
      '<scr<script>ipt>alert(1)</scr</script>ipt>',
      '<img src=x onerror="alert(1)">',
      '<<b>i>text',
      '"><svg onload=alert(1)>',
    ]) {
      const out = sanitizeInput(payload) as string;
      expect(out).not.toMatch(/[<>"']/);
    }
  });

  it('removes nested scheme and handler payloads', () => {
    expect(sanitizeInput('javajavascript:script:alert(1)')).not.toMatch(/javascript\s*:/i);
    expect(sanitizeInput('ononclick==click=x')).not.toMatch(/\bon\w+\s*=/i);
    expect(sanitizeInput('data:text/html')).toBe('text/html');
  });

  it('passes non-strings through', () => {
    expect(sanitizeInput(42)).toBe(42);
    expect(sanitizeInput(null)).toBe(null);
  });
});
