import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import {
  formatBytes,
  formatDate,
  formatDuration,
  getFileIcon,
  getFileType,
  isImageFile,
  sanitizeInput,
} from '../helpers';
import { TransientUploadError } from '../uploadErrors';

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [null, '0 B'],
    [undefined, '0 B'],
    [512, '512 B'],
    [1536, '1.5 KB'],
    [5 * 1024 * 1024, '5 MB'],
    [123.4 * 1024 * 1024, '123.4 MB'],
    [1010 * 1024 * 1024, '1 GB'],
    [2 * 1024 ** 4, '2 TB'],
  ])('%s -> %s', (input, expected) => {
    expect(formatBytes(input as number | null | undefined)).toBe(expected);
  });
});

describe('formatDate', () => {
  it('returns empty for missing input', () => {
    expect(formatDate(null)).toBe('');
    expect(formatDate('')).toBe('');
  });

  it('treats naive strings as UTC', () => {
    expect(formatDate('2024-01-02T03:04:05')).toBe(formatDate('2024-01-02T03:04:05Z'));
  });

  it('accepts offsets, numbers and Date objects', () => {
    const iso = '2024-06-01T12:00:00+00:00';
    const d = new Date(iso);
    expect(formatDate(iso)).toBe(formatDate(d));
    expect(formatDate(d.getTime())).toBe(formatDate(d));
    expect(formatDate('2024-06-01T12:00:00-05:00')).toContain('2024');
  });
});

describe('formatDuration', () => {
  it.each([
    [999, '0s'],
    [45_000, '45s'],
    [125_000, '2m 5s'],
    [3_780_000, '1h 3m'],
  ])('%s ms -> %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('getFileType / isImageFile', () => {
  it.each([
    ['photo.JPG', 'image'],
    ['clip.mkv', 'video'],
    ['book.xlsx', 'excel'],
    ['feed.xml', 'xml'],
    ['notes.md', 'text'],
    ['report.pdf', 'document'],
    ['song.flac', 'audio'],
    ['backup.tar.gz', 'archive'],
    ['main.rs', 'code'],
    ['README', 'file'],
    ['weird.xyz', 'file'],
    ['trailingdot.', 'file'],
  ])('%s -> %s', (name, type) => {
    expect(getFileType(name)).toBe(type);
  });

  it('defaults to file with no name', () => {
    expect(getFileType()).toBe('file');
  });

  it('isImageFile', () => {
    expect(isImageFile('a.png')).toBe(true);
    expect(isImageFile('a.txt')).toBe(false);
  });
});

describe('getFileIcon', () => {
  it('renders an svg icon with the requested size and type colour', () => {
    const { container } = render(<>{getFileIcon('a.png', 32)}</>);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('width')).toBe('32');
    expect(svg.getAttribute('class')).toContain('text-green-500');
  });

  it('falls back to the generic icon', () => {
    const { container } = render(<>{getFileIcon('noext')}</>);
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('text-gray-400');
  });
});

describe('sanitizeInput (helpers)', () => {
  it('strips markup characters and trims strings, passes others through', () => {
    expect(sanitizeInput('  <b>"hi"</b> ')).toBe('bhi/b');
    expect(sanitizeInput(5)).toBe(5);
  });
});

describe('TransientUploadError', () => {
  it('is a named, transient Error', () => {
    const e = new TransientUploadError('retry me');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('TransientUploadError');
    expect(e.transient).toBe(true);
    expect(e.message).toBe('retry me');
  });
});
