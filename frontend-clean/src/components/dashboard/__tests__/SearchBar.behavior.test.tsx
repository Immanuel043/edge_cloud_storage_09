import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SearchBar from '../SearchBar';

vi.mock('../../../config/constants', () => ({ API_URL: 'http://api.test' }));

type Route = (url: string, init?: RequestInit) => unknown;

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

let routes: Record<string, Route>;
let fetchMock: ReturnType<typeof vi.fn>;

function calls(fragment: string) {
  return fetchMock.mock.calls.filter(([u]) => String(u).includes(fragment));
}

function bodyOf(fragment: string, i = -1) {
  const c = calls(fragment).at(i)!;
  return JSON.parse(String((c[1] as RequestInit).body));
}

beforeEach(() => {
  routes = {
    '/search/smart/status': () => json({ semantic_enabled: true, coverage_percent: 42 }),
    '/search/autocomplete': (u) => json({ suggestions: [`${new URL(u).searchParams.get('q')} one`] }),
    '/search/smart': () => json({ results: [{ id: 'a', name: 'a.txt' }], total: 1, mode: 'hybrid', semantic_enabled: true }),
    '/search/': () => json({ files: { hits: [], total: 0 } }),
  };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = Object.keys(routes).find((k) => url.includes(k))!;
    return routes[key]!(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const input = () => screen.getByPlaceholderText('Search files and folders...');

async function focusReady() {
  fireEvent.focus(input());
  await waitFor(() => expect(screen.getByTitle(/AI smart search enabled/)).not.toBeDisabled());
}

describe('SearchBar server search', () => {
  it('submits a smart search with mode and only non-empty filters', async () => {
    const onSearch = vi.fn();
    render(<SearchBar darkMode={false} onSearch={onSearch} />);
    await focusReady();

    fireEvent.click(screen.getByRole('button', { name: 'Toggle filters' }));
    expect(screen.getByText('42% indexed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Semantic/ }));
    fireEvent.change(screen.getByLabelText('File type'), { target: { value: 'application/pdf' } });
    fireEvent.change(screen.getByLabelText('Min size (MB)'), { target: { value: '0.5' } });

    fireEvent.change(input(), { target: { value: 'tax return' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));

    await waitFor(() => expect(onSearch).toHaveBeenCalled());
    expect(bodyOf('/search/smart')).toEqual({
      query: 'tax return',
      filters: { mime_type: 'application/pdf', size_min: 524288 },
      size: 50,
      page: 1,
      mode: 'semantic',
    });
    expect(onSearch).toHaveBeenCalledWith({
      files: { hits: [{ id: 'a', name: 'a.txt' }], total: 1 },
      mode: 'hybrid',
      semantic_enabled: true,
    });
  });

  it('Clear all resets filters', async () => {
    render(<SearchBar darkMode={false} onSearch={vi.fn()} />);
    await focusReady();
    fireEvent.click(screen.getByRole('button', { name: 'Toggle filters' }));
    fireEvent.change(screen.getByLabelText('Storage tier'), { target: { value: 'cold' } });
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-01-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(screen.getByLabelText('Storage tier')).toHaveValue('');
    expect(screen.getByLabelText('From date')).toHaveValue('');
  });

  it('uses the fuzzy keyword endpoint when AI search is toggled off', async () => {
    const onSearch = vi.fn();
    render(<SearchBar darkMode={false} onSearch={onSearch} />);
    await focusReady();
    fireEvent.click(screen.getByTitle(/AI smart search enabled/));
    expect(screen.getByTitle('Enable AI smart search')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.change(input(), { target: { value: 'notes' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(onSearch).toHaveBeenCalledWith({ files: { hits: [], total: 0 } }));
    expect(bodyOf('/search/')).toMatchObject({ query: 'notes', fuzzy: true, filters: {} });
  });

  it.each([
    ['semantic search is disabled on the server', () => json({ semantic_enabled: false })],
    ['the status request fails', () => json({}, 500)],
    ['the status request throws', () => Promise.reject(new Error('offline'))],
  ])('falls back to keyword search when %s', async (_label, status) => {
    routes['/search/smart/status'] = status;
    render(<SearchBar darkMode={false} onSearch={vi.fn()} />);
    fireEvent.focus(input());
    await waitFor(() => expect(screen.getByTitle('Enable AI smart search')).toBeInTheDocument());

    fireEvent.change(input(), { target: { value: 'x' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(calls('/search/')).not.toHaveLength(0));
    expect(calls('/search/').every(([u]) => !String(u).endsWith('/search/smart'))).toBe(true);
  });

  it('ignores blank queries and survives a failed search', async () => {
    const onSearch = vi.fn();
    render(<SearchBar darkMode={false} onSearch={onSearch} />);
    await focusReady();
    fireEvent.change(input(), { target: { value: '   ' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(calls('/search/smart').filter(([u]) => !String(u).includes('status'))).toHaveLength(0);

    routes['/search/smart'] = () => Promise.reject(new Error('down'));
    fireEvent.change(input(), { target: { value: 'q' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(console.error).toHaveBeenCalledWith('Search failed:', expect.any(Error)));
    expect(onSearch).not.toHaveBeenCalled();
  });
});

describe('SearchBar autocomplete', () => {
  it('debounces, shows suggestions, and searches a clicked suggestion', async () => {
    const onSearch = vi.fn();
    render(<SearchBar darkMode={false} onSearch={onSearch} />);
    await focusReady();

    fireEvent.change(input(), { target: { value: 'r' } });
    fireEvent.change(input(), { target: { value: 're' } });
    fireEvent.change(input(), { target: { value: 'rep' } });
    await screen.findByText('rep one');
    expect(calls('/search/autocomplete')).toHaveLength(1);

    fireEvent.click(screen.getByText('rep one'));
    expect(input()).toHaveValue('rep one');
    await waitFor(() => expect(onSearch).toHaveBeenCalled());
    expect(bodyOf('/search/smart').query).toBe('rep one');
    expect(screen.queryByText('rep one', { selector: 'span' })).not.toBeInTheDocument();
  });

  it('hides suggestions on outside click and for short queries', async () => {
    render(
      <div>
        <SearchBar darkMode={false} onSearch={vi.fn()} />
        <p>outside</p>
      </div>
    );
    fireEvent.change(input(), { target: { value: 'abc' } });
    await screen.findByText('abc one');
    fireEvent.mouseDown(screen.getByText('outside'));
    expect(screen.queryByText('abc one')).not.toBeInTheDocument();

    fireEvent.change(input(), { target: { value: 'a' } });
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(screen.queryByText(/one$/)).not.toBeInTheDocument();
  });

  it('ignores an autocomplete response that arrives after a newer one', async () => {
    let releaseOld!: () => void;
    routes['/search/autocomplete'] = (u) => {
      const q = new URL(u).searchParams.get('q');
      if (q === 'old') return new Promise((r) => (releaseOld = () => r(json({ suggestions: ['stale hit'] }))));
      return json({ suggestions: ['fresh hit'] });
    };
    render(<SearchBar darkMode={false} onSearch={vi.fn()} />);
    fireEvent.change(input(), { target: { value: 'old' } });
    await waitFor(() => expect(calls('/search/autocomplete')).toHaveLength(1));
    fireEvent.change(input(), { target: { value: 'new' } });
    await screen.findByText('fresh hit');
    await act(async () => releaseOld());
    expect(screen.queryByText('stale hit')).not.toBeInTheDocument();
    expect(screen.getByText('fresh hit')).toBeInTheDocument();
  });

  it('clear resets the query, notifies the parent and cancels pending autocomplete', async () => {
    const onSearch = vi.fn();
    render(<SearchBar darkMode={false} onSearch={onSearch} />);
    fireEvent.change(input(), { target: { value: 'pending' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(input()).toHaveValue('');
    expect(onSearch).toHaveBeenCalledWith(null);
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(calls('/search/autocomplete')).toHaveLength(0);
  });
});

describe('SearchBar ZK mode', () => {
  const files = [
    { id: '1', name: 'Holiday.JPG', mime_type: 'image/jpeg', size: 10, created_at: 'c' },
    { id: '2', name: 'report.pdf', mime_type: 'application/pdf' },
    { id: '3', name: 'notes.txt', mime_type: 'text/plain' },
    { id: '4', name: 'clip.mov', mime_type: 'video/quicktime' },
    { id: '5', name: 'song.flac', mime_type: 'audio/flac' },
    { id: '6', name: 'data.bin', mime_type: null },
  ] as any[];

  const search = async (q: string) => {
    const onSearch = vi.fn();
    const { unmount } = render(<SearchBar darkMode={false} onSearch={onSearch} zkMode files={files} />);
    fireEvent.change(input(), { target: { value: q } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(onSearch).toHaveBeenCalled());
    unmount();
    return onSearch.mock.calls[0]![0];
  };

  it.each([
    ['holiday', ['1']],
    ['pdf', ['2']],
    ['image', ['1']],
    ['video', ['4']],
    ['audio', ['5']],
    ['document', ['2', '3']],
    ['txt', ['3']],
    ['zzz', []],
  ])('matches %s locally', async (q, ids) => {
    const res = await search(q);
    expect(res.files.hits.map((h: { id: string }) => h.id)).toEqual(ids);
    expect(res).toMatchObject({ mode: 'client-side', zk_mode: true, semantic_enabled: false });
  });

  it('never calls the server and suggests local file names', async () => {
    render(<SearchBar darkMode={false} onSearch={vi.fn()} zkMode files={files} />);
    expect(screen.queryByRole('button', { name: 'Toggle filters' })).not.toBeInTheDocument();
    expect(screen.getByTitle(/Zero-Knowledge Mode/)).toBeInTheDocument();
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'no' } });
    await screen.findByText('notes.txt');
    fireEvent.submit(screen.getByRole('search'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
