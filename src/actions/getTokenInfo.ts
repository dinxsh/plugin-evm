import type { Action, ActionExample, HandlerCallback, IAgentRuntime, Memory, State } from '@elizaos/core';
import { elizaLogger } from '@elizaos/core';

const GOLDRUSH_API_BASE = 'https://api.covalenthq.com/v1';
const MAX_RESULTS = 3;

interface TokenSearchItem {
  chain_id?: number;
  chain_name?: string;
  contract_address?: string;
  contract_name?: string;
  contract_ticker_symbol?: string;
  contract_decimals?: number;
  quote_rate?: number;
  quote_rate_24h?: number;
  market_cap_usd?: number;
  logo_url?: string;
}

interface SearchResponseItem {
  result_type?: string;
  match_score?: number;
  match_reason?: string;
  item?: TokenSearchItem;
  // some API versions return token fields directly on the item
  chain_name?: string;
  contract_address?: string;
  contract_name?: string;
  contract_ticker_symbol?: string;
  quote_rate?: number;
  market_cap_usd?: number;
}

/**
 * Calls the GoldRush REST search endpoint and returns token results.
 * The SDK does not expose this endpoint, so we call it directly.
 */
async function searchTokens(query: string, apiKey: string): Promise<TokenSearchItem[]> {
  const url = `${GOLDRUSH_API_BASE}/search/?q=${encodeURIComponent(query)}&limit=5`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
  });

  if (!resp.ok) {
    throw new Error(`GoldRush search API returned ${resp.status}: ${resp.statusText}`);
  }

  const json = await resp.json();
  const rawItems: SearchResponseItem[] = json?.data?.items ?? [];

  // Normalise: items may be { result_type, item: {...} } or direct token objects
  const tokens: TokenSearchItem[] = rawItems
    .filter((entry) => {
      if (entry.result_type) return entry.result_type === 'token';
      return !!(entry.contract_address || entry.contract_ticker_symbol);
    })
    .map((entry) => (entry.item ?? entry) as TokenSearchItem)
    .filter((t) => !!t.contract_address);

  return tokens;
}

const formatMcap = (mcap: number | null | undefined): string => {
  if (mcap == null || mcap === 0) return 'N/A';
  if (mcap >= 1e9) return `${(mcap / 1e9).toFixed(1)}B`;
  if (mcap >= 1e6) return `${(mcap / 1e6).toFixed(1)}M`;
  if (mcap >= 1e3) return `${(mcap / 1e3).toFixed(1)}K`;
  return mcap.toFixed(0);
};

/**
 * Extracts the token search term from a natural language message.
 * Returns null if no token identifier can be found.
 */
export const extractTokenQuery = (text: string): string | null => {
  // Contract address takes highest priority
  const addressMatch = text.match(/(0x[a-fA-F0-9]{40})/);
  if (addressMatch) return addressMatch[1];

  const patterns = [
    // "what is Pepe", "what is the Pepe token", "find Chainlink price" — allow trailing non-alphanum (e.g. "?")
    /(?:what is|what's|find|look up|search for|info (?:on|about)|tell me about)\s+(?:the\s+)?([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)??)(?:\s+token|\s+coin|\s+on\s|\s+price|[^A-Za-z0-9]|$)/i,
    /token[:\s]+([A-Za-z0-9]+)/i,
    // "swap 1 ETH for PEPE", "buy 100 USDC for WBTC" — .+? skips amount + from-token
    /(?:swap|buy|sell)\s+.+?\s+(?:for|to)\s+([A-Za-z0-9]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]?.trim()) return match[1].trim();
  }

  return null;
};

export const getTokenInfoAction: Action = {
  name: 'GET_TOKEN_INFO',

  similes: ['FIND_TOKEN', 'LOOKUP_TOKEN', 'TOKEN_INFO', 'WHAT_IS_TOKEN', 'SEARCH_TOKEN'],

  description:
    'Look up a token by name, symbol, or contract address. ' +
    'Returns current price, chain, contract address, and market data. ' +
    'Use this before swapping to find the correct token contract.',

  validate: async (runtime: IAgentRuntime) => {
    return !!runtime.getSetting('GOLDRUSH_API_KEY');
  },

  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    _state?: State,
    _options?: any,
    callback?: HandlerCallback
  ): Promise<boolean> => {
    const apiKey = runtime.getSetting('GOLDRUSH_API_KEY');
    if (!apiKey) {
      await callback?.({
        text: 'Token lookup requires GOLDRUSH_API_KEY to be configured.',
      });
      return false;
    }

    const query = extractTokenQuery(message.content.text ?? '');
    if (!query) {
      await callback?.({
        text: 'Please specify a token name, symbol, or contract address.',
      });
      return false;
    }

    try {
      const tokens = await searchTokens(query, apiKey);

      if (!tokens.length) {
        await callback?.({
          text:
            `No token found matching "${query}". ` +
            'Try using the full name, ticker symbol, or contract address.',
        });
        return false;
      }

      const topTokens = tokens.slice(0, MAX_RESULTS);

      const formatted = topTokens
        .map((token) => {
          const price =
            token.quote_rate != null ? `$${token.quote_rate.toFixed(6)}` : 'unknown';
          const change =
            token.quote_rate_24h != null
              ? ` (24h: ${token.quote_rate_24h >= 0 ? '+' : ''}${token.quote_rate_24h.toFixed(2)}%)`
              : '';
          return (
            `${token.contract_ticker_symbol ?? '???'} (${token.contract_name ?? 'Unknown'})\n` +
            `  Chain: ${token.chain_name ?? 'unknown'}\n` +
            `  Contract: ${token.contract_address}\n` +
            `  Price: ${price}${change}\n` +
            `  Market Cap: $${formatMcap(token.market_cap_usd)}`
          );
        })
        .join('\n\n');

      await callback?.({
        text:
          `Found ${tokens.length} token(s) matching "${query}":\n\n` +
          `${formatted}\n\n` +
          `Powered by GoldRush (goldrush.dev)`,
        content: {
          tokens: topTokens,
          query,
          topResult: topTokens[0],
        },
      });

      return true;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      elizaLogger.error(`GET_TOKEN_INFO error for query "${query}":`, msg);
      await callback?.({
        text: `Token lookup failed: ${msg}. Please try again.`,
      });
      return false;
    }
  },

  examples: [
    [
      {
        user: '{{user1}}',
        content: { text: 'What is the Pepe token?' },
      },
      {
        user: '{{agent}}',
        content: {
          text: "Found 1 token(s) matching 'Pepe':\n\nPEPE (Pepe)\n  Chain: eth-mainnet\n  Contract: 0x6982508145454ce325ddbe47a25d4ec3d2311933\n  Price: $0.00000842\n  Market Cap: $3.5B\n\nPowered by GoldRush (goldrush.dev)",
          action: 'GET_TOKEN_INFO',
        },
      },
    ],
    [
      {
        user: '{{user1}}',
        content: { text: 'Find me information about USDC on Base' },
      },
      {
        user: '{{agent}}',
        content: {
          text: "Found 1 token(s) matching 'USDC':\n\nUSDC (USD Coin)\n  Chain: base-mainnet\n  Contract: 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913\n  Price: $1.000000\n  Market Cap: $45.2B\n\nPowered by GoldRush (goldrush.dev)",
          action: 'GET_TOKEN_INFO',
        },
      },
    ],
  ] as ActionExample[][],
};
