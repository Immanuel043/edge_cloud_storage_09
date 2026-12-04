import { readFileSync } from 'fs';
import { resolve } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MP4Parser, { byteOffsetToChunkIndex, parse, timeToByteOffset } from '../MP4Parser';

function fixture(name: string): ArrayBuffer {
  const b = readFileSync(resolve(__dirname, '../../../test/fixtures', name));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

// --- tiny ISO-BMFF builder -------------------------------------------------
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const fourcc = (t: string) => [...t].map((c) => c.charCodeAt(0));
const zeros = (n: number) => new Array<number>(n).fill(0);
const box = (type: string, ...parts: number[][]) => {
  const body = parts.flat();
  return [...u32(8 + body.length), ...fourcc(type), ...body];
};
const full = (type: string, version: number, ...parts: number[][]) =>
  box(type, [version, 0, 0, 0], ...parts);
const buf = (bytes: number[]) => new Uint8Array(bytes).buffer;

const mvhd = (version: 0 | 1, timescale: number, duration: number) =>
  version === 1
    ? full('mvhd', 1, u64(1), u64(2), u32(timescale), u64(duration), zeros(80))
    : full('mvhd', 0, u32(1), u32(2), u32(timescale), u32(duration), zeros(80));
const mdhd = (version: 0 | 1, timescale: number) =>
  version === 1
    ? full('mdhd', 1, u64(1), u64(2), u32(timescale), u64(0), zeros(4))
    : full('mdhd', 0, u32(1), u32(2), u32(timescale), u32(0), zeros(4));
const hdlr = (handler: string) => full('hdlr', 0, u32(0), fourcc(handler), zeros(12), [0]);
const stsd = (...entries: number[][]) => full('stsd', 0, u32(entries.length), ...entries);
// Visual sample entry: 8 header + 78 fixed bytes, then child boxes (avcC at +86).
const visual = (type: string, ...children: number[][]) => box(type, zeros(78), ...children);
const avcC = (profile: number, compat: number, level: number) =>
  box('avcC', [1, profile, compat, level], zeros(4));
const audio = (type: string) => box(type, zeros(28));

interface VideoTables {
  stts: [number, number][];
  stsc: [number, number, number][];
  offsets: number[];
  co64?: boolean;
  sizes?: number[];
  defaultSize?: number;
  sampleCount?: number;
  sync?: number[];
}
const stbl = (sd: number[], t: VideoTables) =>
  box(
    'stbl',
    sd,
    full('stts', 0, u32(t.stts.length), ...t.stts.map(([c, d]) => [...u32(c), ...u32(d)])),
    full('stsc', 0, u32(t.stsc.length), ...t.stsc.map((e) => e.flatMap(u32))),
    t.co64
      ? full('co64', 0, u32(t.offsets.length), ...t.offsets.map(u64))
      : full('stco', 0, u32(t.offsets.length), ...t.offsets.map(u32)),
    full(
      'stsz',
      0,
      u32(t.defaultSize ?? 0),
      u32(t.sampleCount ?? t.sizes?.length ?? 0),
      ...(t.defaultSize ? [] : (t.sizes ?? []).map(u32))
    ),
    ...(t.sync ? [full('stss', 0, u32(t.sync.length), ...t.sync.map(u32))] : [])
  );
const trak = (handler: string, mdhdBox: number[] | null, stblBox: number[]) =>
  box('trak', box('mdia', ...(mdhdBox ? [mdhdBox] : []), hdlr(handler), box('minf', stblBox)));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('parse: real ffmpeg output', () => {
  it('reads duration, codecs and keyframe byte offsets (matches ffprobe)', () => {
    const r = parse(fixture('keyframes-3s.mp4'));
    expect(r.duration).toBe(3);
    expect(r.timescale).toBe(1000);
    expect(r.hasVideo).toBe(true);
    expect(r.hasAudio).toBe(true);
    expect(r.isFragmented).toBe(false);
    expect(r.videoCodec).toMatch(/^avc1\.[0-9a-f]{6}$/);
    expect(r.audioCodec).toBe('mp4a.40.2');
    expect(r.codecs).toBe(`${r.videoCodec},mp4a.40.2`);
    // ffprobe -show_entries packet=pts_time,pos,flags (K packets)
    expect(r.seekTable.map((e) => [e.time, e.byteOffset, e.sampleIndex])).toEqual([
      [0, 2574, 1],
      [1, 7011, 11],
      [2, 10797, 21],
    ]);
    expect(r.mdatOffset).toBeGreaterThan(r.moovOffset);
  });

  it('flags fragmented MP4 (mvex present)', () => {
    const r = parse(fixture('fragmented.mp4'));
    expect(r.isFragmented).toBe(true);
    expect(r.hasVideo).toBe(true);
    expect(r.seekTable).toEqual([]);
  });

  it('maps keyframes to encrypted chunk indices', () => {
    const r = parse(fixture('keyframes-3s.mp4'), 8192);
    expect(r.seekTable.map((e) => e.chunkIndex)).toEqual([0, 0, 1]);
  });
});

describe('parse: synthetic boxes', () => {
  it('returns defaults when there is no moov', () => {
    const r = parse(buf(box('ftyp', fourcc('isom'))));
    expect(r.duration).toBe(0);
    expect(r.codecs).toBe('');
    expect(console.error).toHaveBeenCalled();
  });

  it('handles v1 headers, co64, default sample size and per-track timescale', () => {
    const video = trak(
      'vide',
      mdhd(1, 10),
      stbl(stsd(visual('avc1', avcC(0x64, 0x00, 0x28))), {
        stts: [[4, 5]],
        stsc: [[1, 2, 1]],
        offsets: [1000, 5000],
        co64: true,
        defaultSize: 100,
        sampleCount: 4,
        sync: [1, 3],
      })
    );
    const r = parse(buf(box('moov', mvhd(1, 600, 1200), video)));
    expect(r.duration).toBe(2);
    expect(r.videoCodec).toBe('avc1.640028');
    expect(r.audioCodec).toBeNull();
    expect(r.codecs).toBe('avc1.640028');
    // samples are 0.5s apart at timescale 10; sync samples 1 and 3
    expect(r.seekTable.map((e) => [e.time, e.byteOffset])).toEqual([
      [0, 1000],
      [1, 5000],
    ]);
  });

  it('walks multiple stts/stsc entries and treats every sample as sync without stss', () => {
    const video = trak(
      'vide',
      mdhd(0, 100),
      stbl(stsd(visual('avc1')), {
        stts: [
          [2, 10],
          [2, 50],
        ],
        stsc: [
          [1, 1, 1],
          [2, 3, 1],
        ],
        offsets: [0, 64],
        sizes: [16, 8, 8, 8],
      })
    );
    const r = parse(buf(box('moov', mvhd(0, 100, 200), video)));
    expect(r.videoCodec).toBe('avc1.640028'); // avc1 without avcC -> default
    expect(r.seekTable.map((e) => [e.time, e.byteOffset])).toEqual([
      [0, 0],
      [0.1, 64],
      [0.2, 72],
      [0.7, 80],
    ]);
  });

  it.each([
    ['hev1', 'hev1.1.6.L93.B0'],
    ['hvc1', 'hev1.1.6.L93.B0'],
    ['vp09', 'vp09.00.10.08'],
    ['av01', 'av01.0.04M.08'],
    ['xxxx', 'avc1.640028'],
  ])('video sample entry %s -> %s', (type, codec) => {
    const video = trak('vide', null, box('stbl', stsd(visual(type))));
    expect(parse(buf(box('moov', mvhd(0, 1000, 1000), video))).videoCodec).toBe(codec);
  });

  it.each([
    ['mp4a', 'mp4a.40.2'],
    ['ac-3', 'ac-3'],
    ['ec-3', 'ec-3'],
    ['Opus', 'opus'],
    ['zzzz', 'mp4a.40.2'],
  ])('audio sample entry %s -> %s', (type, codec) => {
    const sound = trak('soun', null, box('stbl', stsd(audio(type))));
    const r = parse(buf(box('moov', mvhd(0, 1000, 1000), sound)));
    expect(r.audioCodec).toBe(codec);
    expect(r.hasVideo).toBe(false);
  });

  it('ignores a zero timescale instead of producing NaN', () => {
    const r = parse(buf(box('moov', mvhd(0, 0, 100))));
    expect(r.duration).toBe(0);
    expect(r.timescale).toBe(90000);
  });

  it('follows 64-bit and to-end-of-file atom sizes', () => {
    const moov = box('moov', mvhd(0, 10, 50));
    // 'free' with size==1 and a 64-bit largesize of 16 (header only)
    const large = [...u32(1), ...fourcc('free'), ...u64(16)];
    // mdat with size 0 extends to EOF
    const mdat = [...u32(0), ...fourcc('mdat'), ...zeros(8)];
    const data = [...large, ...moov, ...mdat];
    const r = parse(buf(data));
    expect(r.duration).toBe(5);
    expect(r.moovOffset).toBe(16);
    expect(r.mdatOffset).toBe(16 + moov.length);
  });

  it('stops on a truncated header', () => {
    expect(parse(buf([...u32(1), ...fourcc('free'), 0, 0])).moovOffset).toBe(0);
  });
});

describe('timeToByteOffset', () => {
  const table = [0, 2, 4, 6, 8].map((t, i) => ({
    time: t,
    byteOffset: t * 100,
    sampleIndex: i + 1,
    chunkIndex: Math.floor(t / 4),
    isKeyframe: true,
  }));

  it('returns zero for an empty table', () => {
    expect(timeToByteOffset(5, [])).toEqual({ time: 0, byteOffset: 0, chunkIndex: 0 });
  });

  it.each([
    [-1, 0],
    [0, 0],
    [1.9, 0],
    [2, 2],
    [5, 4],
    [7.99, 6],
    [8, 8],
    [100, 8],
  ])('t=%s -> keyframe at %s', (t, expected) => {
    expect(timeToByteOffset(t, table).time).toBe(expected);
  });

  it('agrees with a linear scan for every table length', () => {
    for (let n = 1; n <= 9; n++) {
      const tbl = table.concat(table.map((e) => ({ ...e, time: e.time + 10 }))).slice(0, n);
      for (let t = -1; t <= 20; t += 0.5) {
        const expected = [...tbl].reverse().find((e) => e.time <= t) ?? tbl[0];
        expect(timeToByteOffset(t, tbl)).toBe(expected);
      }
    }
  });
});

describe('byteOffsetToChunkIndex', () => {
  it('uses 64MB chunks by default', () => {
    expect(byteOffsetToChunkIndex(0)).toBe(0);
    expect(byteOffsetToChunkIndex(64 * 1024 * 1024 - 1)).toBe(0);
    expect(byteOffsetToChunkIndex(64 * 1024 * 1024)).toBe(1);
    expect(byteOffsetToChunkIndex(25, 10)).toBe(2);
  });

  it('default export exposes the helpers', () => {
    expect(MP4Parser.parse).toBe(parse);
    expect(MP4Parser.timeToByteOffset).toBe(timeToByteOffset);
  });
});
