import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the spam lists package before importing checkTokenSpam
vi.mock('@covalenthq/goldrush-enhanced-spam-lists', () => ({
  Confidence: { YES: 'yes', MAYBE: 'maybe' },
  isERC20Spam: vi.fn(),
}));

import { checkTokenSpam } from '../utils/spamCheck';
import { isERC20Spam } from '@covalenthq/goldrush-enhanced-spam-lists';

const MOCK_API_KEY = 'test-api-key';
const TOKEN_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';
const SPAM_ADDRESS = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('checkTokenSpam', () => {
  describe('skip conditions — always returns UNKNOWN, shouldBlock: false', () => {
    it('returns UNKNOWN when API key is missing', async () => {
      const result = await checkTokenSpam(TOKEN_ADDRESS, 'mainnet', '');
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(isERC20Spam).not.toHaveBeenCalled();
    });

    it('returns UNKNOWN for native token zero address', async () => {
      const result = await checkTokenSpam(
        '0x0000000000000000000000000000000000000000',
        'mainnet',
        MOCK_API_KEY
      );
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(isERC20Spam).not.toHaveBeenCalled();
    });

    it('returns UNKNOWN for "native" token string', async () => {
      const result = await checkTokenSpam('native', 'mainnet', MOCK_API_KEY);
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(isERC20Spam).not.toHaveBeenCalled();
    });

    it('returns UNKNOWN for empty token address', async () => {
      const result = await checkTokenSpam('', 'mainnet', MOCK_API_KEY);
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(isERC20Spam).not.toHaveBeenCalled();
    });

    it('returns UNKNOWN for unsupported chain without calling spam list', async () => {
      const result = await checkTokenSpam(TOKEN_ADDRESS, 'arbitrum', MOCK_API_KEY);
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(isERC20Spam).not.toHaveBeenCalled();
    });
  });

  describe('HIGH confidence spam — shouldBlock: true', () => {
    it('blocks transfer when token is HIGH confidence spam (Confidence.YES)', async () => {
      vi.mocked(isERC20Spam)
        .mockResolvedValueOnce(true)  // YES confidence check → spam
        .mockResolvedValueOnce(false); // MAYBE confidence check (should not be reached)

      const result = await checkTokenSpam(SPAM_ADDRESS, 'mainnet', MOCK_API_KEY);

      expect(result.isSpam).toBe(true);
      expect(result.risk).toBe('HIGH');
      expect(result.shouldBlock).toBe(true);
      expect(result.reason).toMatch(/HIGH confidence spam/);
      // MAYBE check should be skipped once YES matched
      expect(isERC20Spam).toHaveBeenCalledTimes(1);
    });

    it('calls isERC20Spam with correct network mapping for mainnet', async () => {
      vi.mocked(isERC20Spam).mockResolvedValue(true);

      await checkTokenSpam(TOKEN_ADDRESS, 'mainnet', MOCK_API_KEY);

      expect(isERC20Spam).toHaveBeenCalledWith(TOKEN_ADDRESS, 'eth-mainnet', 'yes');
    });

    it('calls isERC20Spam with correct network mapping for base', async () => {
      vi.mocked(isERC20Spam).mockResolvedValue(true);

      await checkTokenSpam(TOKEN_ADDRESS, 'base', MOCK_API_KEY);

      expect(isERC20Spam).toHaveBeenCalledWith(TOKEN_ADDRESS, 'base-mainnet', 'yes');
    });

    it('calls isERC20Spam with correct network mapping for optimism', async () => {
      vi.mocked(isERC20Spam).mockResolvedValue(true);

      await checkTokenSpam(TOKEN_ADDRESS, 'optimism', MOCK_API_KEY);

      expect(isERC20Spam).toHaveBeenCalledWith(TOKEN_ADDRESS, 'op-mainnet', 'yes');
    });

    it('calls isERC20Spam with correct network mapping for polygon', async () => {
      vi.mocked(isERC20Spam).mockResolvedValue(true);

      await checkTokenSpam(TOKEN_ADDRESS, 'polygon', MOCK_API_KEY);

      expect(isERC20Spam).toHaveBeenCalledWith(TOKEN_ADDRESS, 'pol-mainnet', 'yes');
    });
  });

  describe('MEDIUM confidence spam — shouldBlock: false', () => {
    it('warns but does not block when token is MAYBE spam', async () => {
      vi.mocked(isERC20Spam)
        .mockResolvedValueOnce(false) // YES confidence → not high-confidence spam
        .mockResolvedValueOnce(true); // MAYBE confidence → possible spam

      const result = await checkTokenSpam(TOKEN_ADDRESS, 'mainnet', MOCK_API_KEY);

      expect(result.isSpam).toBe(true);
      expect(result.risk).toBe('MEDIUM');
      expect(result.shouldBlock).toBe(false);
      expect(result.reason).toMatch(/possible spam/);
      expect(isERC20Spam).toHaveBeenCalledTimes(2);
    });
  });

  describe('LOW risk — clean token', () => {
    it('returns LOW risk and does not block when token passes both checks', async () => {
      vi.mocked(isERC20Spam)
        .mockResolvedValueOnce(false) // YES confidence → clean
        .mockResolvedValueOnce(false); // MAYBE confidence → clean

      const result = await checkTokenSpam(TOKEN_ADDRESS, 'mainnet', MOCK_API_KEY);

      expect(result.isSpam).toBe(false);
      expect(result.risk).toBe('LOW');
      expect(result.shouldBlock).toBe(false);
    });
  });

  describe('fail-open behaviour', () => {
    it('returns UNKNOWN and does not block when the spam list API throws', async () => {
      vi.mocked(isERC20Spam).mockRejectedValue(new Error('Network error'));

      const result = await checkTokenSpam(TOKEN_ADDRESS, 'mainnet', MOCK_API_KEY);

      expect(result.isSpam).toBe(false);
      expect(result.risk).toBe('UNKNOWN');
      expect(result.shouldBlock).toBe(false);
      expect(result.reason).toMatch(/unavailable/);
    });
  });
});
