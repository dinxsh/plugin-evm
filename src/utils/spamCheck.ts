import { Confidence, isERC20Spam } from '@covalenthq/goldrush-enhanced-spam-lists';

export type SpamRisk = 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';

export interface SpamCheckResult {
  isSpam: boolean;
  risk: SpamRisk;
  reason: string;
  shouldBlock: boolean;
}

// Map from viem chain names to goldrush-enhanced-spam-lists network identifiers.
// Only these 6 networks are covered; all others pass through without a check.
const SPAM_CHAIN_MAP: Record<string, string> = {
  mainnet: 'eth-mainnet',
  base: 'base-mainnet',
  optimism: 'op-mainnet',
  polygon: 'pol-mainnet',
  bsc: 'bsc-mainnet',
  gnosis: 'gnosis-mainnet',
};

const NATIVE_ZERO = '0x0000000000000000000000000000000000000000';

/**
 * Checks whether a token contract is flagged as spam by GoldRush Enhanced Spam Lists.
 *
 * Behavior rules:
 * - HIGH (Confidence.YES)  → shouldBlock: true  — caller must abort the transaction
 * - MEDIUM (Confidence.MAYBE) → shouldBlock: false — caller should warn but may proceed
 * - UNKNOWN (no key / unsupported chain / check failed) → shouldBlock: false — fail open
 * - Native token (zero address / "native") → skipped entirely, returns UNKNOWN
 */
export async function checkTokenSpam(
  tokenAddress: string,
  chainName: string,
  apiKey: string
): Promise<SpamCheckResult> {
  // Skip for native tokens or when API key is absent
  if (!apiKey || !tokenAddress || tokenAddress === 'native' || tokenAddress === NATIVE_ZERO) {
    return {
      isSpam: false,
      risk: 'UNKNOWN',
      reason: 'Native token or no API key',
      shouldBlock: false,
    };
  }

  // Map viem chain name → spam-list network; unsupported chains pass through
  const spamNetwork = SPAM_CHAIN_MAP[chainName];
  if (!spamNetwork) {
    return {
      isSpam: false,
      risk: 'UNKNOWN',
      reason: `Chain ${chainName} not covered by spam lists`,
      shouldBlock: false,
    };
  }

  try {
    // YES confidence = definite spam → block the transaction
    const isHighConfidence = await isERC20Spam(tokenAddress, spamNetwork, Confidence.YES);
    if (isHighConfidence) {
      return {
        isSpam: true,
        risk: 'HIGH',
        reason: 'Token flagged as HIGH confidence spam by GoldRush',
        shouldBlock: true,
      };
    }

    // MAYBE confidence = possible spam → warn, but allow
    const isMaybeSpam = await isERC20Spam(tokenAddress, spamNetwork, Confidence.MAYBE);
    if (isMaybeSpam) {
      return {
        isSpam: true,
        risk: 'MEDIUM',
        reason: 'Token flagged as possible spam — proceed with caution',
        shouldBlock: false,
      };
    }

    return {
      isSpam: false,
      risk: 'LOW',
      reason: 'Token passed spam check',
      shouldBlock: false,
    };
  } catch {
    // Fail open — a check failure must never block a legitimate transaction
    return {
      isSpam: false,
      risk: 'UNKNOWN',
      reason: 'Spam check unavailable',
      shouldBlock: false,
    };
  }
}
