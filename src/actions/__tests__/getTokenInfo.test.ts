import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTokenInfoAction, extractTokenQuery } from '../getTokenInfo';

// ─── Mock runtime ──────────────────────────────────────────────────────────────

const makeRuntime = (apiKey: string | null = 'test-api-key') => ({
  getSetting: vi.fn((key: string) => (key === 'GOLDRUSH_API_KEY' ? apiKey : null)),
});

const makeMessage = (text: string) => ({
  content: { text },
});

// ─── Sample API fixture ────────────────────────────────────────────────────────

const PEPE_TOKEN = {
  chain_id: 1,
  chain_name: 'eth-mainnet',
  contract_address: '0x6982508145454ce325ddbe47a25d4ec3d2311933',
  contract_name: 'Pepe',
  contract_ticker_symbol: 'PEPE',
  contract_decimals: 18,
  quote_rate: 0.00000842,
  quote_rate_24h: 5.2,
  market_cap_usd: 3_500_000_000,
};

const mockSearchResponse = (tokens: object[], wrapInResultType = false) => ({
  data: {
    items: tokens.map((t) =>
      wrapInResultType ? { result_type: 'token', match_score: 1, item: t } : t
    ),
  },
});

const stubFetch = (body: object, ok = true) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok,
      status: ok ? 200 : 500,
      statusText: ok ? 'OK' : 'Internal Server Error',
      json: () => Promise.resolve(body),
    })
  );
};

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ─── extractTokenQuery ────────────────────────────────────────────────────────

describe('extractTokenQuery', () => {
  it('extracts a contract address', () => {
    expect(extractTokenQuery('look up 0x6982508145454ce325ddbe47a25d4ec3d2311933')).toBe(
      '0x6982508145454ce325ddbe47a25d4ec3d2311933'
    );
  });

  it('extracts token name from "what is Pepe"', () => {
    expect(extractTokenQuery('what is Pepe?')).toBe('Pepe');
  });

  it('extracts token name from "what is the Pepe token"', () => {
    expect(extractTokenQuery('what is the Pepe token')).toBe('Pepe');
  });

  it('extracts ticker from swap intent "swap 1 ETH for PEPE"', () => {
    expect(extractTokenQuery('swap 1 ETH for PEPE')).toBe('PEPE');
  });

  it('returns null for unrecognised input', () => {
    expect(extractTokenQuery('hello world')).toBeNull();
  });
});

// ─── validate ─────────────────────────────────────────────────────────────────

describe('validate', () => {
  it('returns true when GOLDRUSH_API_KEY is set', async () => {
    const result = await getTokenInfoAction.validate!(makeRuntime() as any, {} as any);
    expect(result).toBe(true);
  });

  it('returns false when GOLDRUSH_API_KEY is missing', async () => {
    const result = await getTokenInfoAction.validate!(makeRuntime(null) as any, {} as any);
    expect(result).toBe(false);
  });
});

// ─── handler ──────────────────────────────────────────────────────────────────

describe('handler', () => {
  it('calls callback with error and returns false when API key is missing', async () => {
    const runtime = makeRuntime(null);
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      runtime as any,
      makeMessage('what is Pepe?') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('GOLDRUSH_API_KEY') })
    );
  });

  it('calls callback with error and returns false when query cannot be extracted', async () => {
    const runtime = makeRuntime();
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      runtime as any,
      makeMessage('hello world') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('token name') })
    );
  });

  it('returns true and formatted results for a successful token search', async () => {
    stubFetch(mockSearchResponse([PEPE_TOKEN]));
    const runtime = makeRuntime();
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      runtime as any,
      makeMessage('what is Pepe token') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(true);
    const callArg = callback.mock.calls[0][0];
    expect(callArg.text).toContain('PEPE');
    expect(callArg.text).toContain('eth-mainnet');
    expect(callArg.text).toContain('0x6982508145454ce325ddbe47a25d4ec3d2311933');
    expect(callArg.text).toContain('GoldRush');
  });

  it('topResult in callback content matches the first search result', async () => {
    stubFetch(mockSearchResponse([PEPE_TOKEN]));
    const callback = vi.fn();

    await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    const { content } = callback.mock.calls[0][0];
    expect(content.topResult).toMatchObject({
      contract_ticker_symbol: 'PEPE',
      contract_address: PEPE_TOKEN.contract_address,
    });
    expect(content.tokens[0]).toMatchObject({ contract_ticker_symbol: 'PEPE' });
  });

  it('handles the wrapped { result_type, item } response format', async () => {
    stubFetch(mockSearchResponse([PEPE_TOKEN], true));
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(true);
    const { content } = callback.mock.calls[0][0];
    expect(content.topResult.contract_address).toBe(PEPE_TOKEN.contract_address);
  });

  it('calls callback with not-found message and returns false when API returns no tokens', async () => {
    stubFetch({ data: { items: [] } });
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('No token found') })
    );
  });

  it('calls callback with error and returns false when fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Token lookup failed') })
    );
  });

  it('calls callback with error and returns false when API returns non-OK status', async () => {
    stubFetch({}, false);
    const callback = vi.fn();

    const result = await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Token lookup failed') })
    );
  });

  it('returns at most 3 results even when API returns more', async () => {
    const manyTokens = Array.from({ length: 5 }, (_, i) => ({
      ...PEPE_TOKEN,
      contract_address: `0x${i.toString().padStart(40, '0')}`,
      contract_ticker_symbol: `TKN${i}`,
    }));
    stubFetch(mockSearchResponse(manyTokens));
    const callback = vi.fn();

    await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('what is Pepe') as any,
      undefined,
      undefined,
      callback
    );

    const { content } = callback.mock.calls[0][0];
    expect(content.tokens).toHaveLength(3);
  });

  it('looks up by contract address directly', async () => {
    stubFetch(mockSearchResponse([PEPE_TOKEN]));
    const callback = vi.fn();

    await getTokenInfoAction.handler!(
      makeRuntime() as any,
      makeMessage('look up 0x6982508145454ce325ddbe47a25d4ec3d2311933') as any,
      undefined,
      undefined,
      callback
    );

    // Verify fetch was called with the contract address as the query
    const fetchCall = (fetch as any).mock.calls[0];
    expect(fetchCall[0]).toContain('0x6982508145454ce325ddbe47a25d4ec3d2311933');
  });
});
