import { type IAgentRuntime, Service } from '@elizaos/core';
import {
  CACHE_REFRESH_INTERVAL_MS,
  EVM_SERVICE_NAME,
  EVM_WALLET_DATA_CACHE_KEY,
} from './constants';
import { type WalletProvider, initWalletProvider } from './providers/wallet';
import type { SupportedChain } from './types';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import {
  createPublicClient,
  http,
  isAddress,
  verifyMessage,
  formatUnits,
  parseUnits,
  encodeFunctionData,
  decodeFunctionResult
} from 'viem'
import * as viemChains from 'viem/chains'
import type { Address, Hash, Chain } from 'viem'

export interface EVMWalletData {
  address: string;
  chains: {
    chainName: string;
    name: string;
    balance: string;
    symbol: string;
    chainId: number;
  }[];
  timestamp: number;
}

/**
 * EVM Chain Service
 * 
 * This service implements the IChainService interface through duck typing (structural typing).
 * It provides all required methods to be compatible with the intel plugin's TradeChainService
 * without directly importing the IChainService type, allowing it to work even when the intel
 * plugin is not included.
 * 
 * Implements methods for:
 * - Wallet & Key Management: createWallet, getPubkeysFromSecrets, detectPubkeysFromString, etc.
 * - Address Validation: isValidAddress, AreValidAddresses, getAddressesTypes
 * - Signature Operations: signMessages, verifySignature
 * - Balance & Portfolio: getBalances, getPortfolio
 * - Transfers: transfer
 * - Trading: listExchanges, selectExchange, doSwapOnExchange
 */
export class EVMService extends Service {
  static serviceType: string = EVM_SERVICE_NAME;
  capabilityDescription = 'EVM blockchain wallet access';

  private walletProvider: WalletProvider | null = null;
  private refreshInterval: NodeJS.Timeout | null = null;

  /**
   * Exchange Registry for DEX integrations
   * 
   * External plugins (Uniswap, 1inch, etc.) can register themselves to provide swap functionality.
   * 
   * @example How a Uniswap plugin would register:
   * ```typescript
   * // In plugin-uniswap/src/index.ts:
   * export const uniswapPlugin: Plugin = {
   *   name: 'uniswap',
   *   init: async (_, runtime) => {
   *     const evmService = runtime.getService('evm') as EVMService;
   *     if (evmService) {
   *       await evmService.registerExchange({
   *         name: 'Uniswap V3',
   *         chain: 'ethereum',
   *         executeSwap: async (params) => {
   *           // Uniswap-specific swap logic
   *         }
   *       });
   *     }
   *   }
   * };
   * ```
   */
  private exchangeRegistry: Record<number, any> = {};
  private lastRefreshTimestamp = 0;
  public publicClient: any;

  constructor(protected runtime: IAgentRuntime) {
    super();
    this.exchangeRegistry = {};

    // Create a public client with batch transport enabled
    // This batches multiple JSON-RPC calls into a single HTTP request
    // Reduces network overhead from N requests to 1 request
    // When multiple calls are made within the 'wait' period, viem automatically
    // combines them into a single JSON-RPC batch request
    this.publicClient = createPublicClient({
      // FIXME: one for each chain?
      chain: viemChains.mainnet,
      transport: http(undefined, {
        batch: {
          wait: 10, // Wait up to 10ms to batch calls together
        }
      })
    })
  }

  /**
   * Creates a new EVM wallet by generating a keypair
   * @returns {Promise<{publicKey: string, privateKey: string}>} Object containing 0x-prefixed public and private keys
   */
  public async createWallet(): Promise<{ publicKey: string; privateKey: string }> {
    // Generate a random private key
    const privateKey = generatePrivateKey()

    // Derive the account from the private key
    const account = privateKeyToAccount(privateKey)

    return {
      // these are both prefixed with 0x
      privateKey,
      publicKey: account.address,
    };
  }

  /**
   * Derives public keys (addresses) from an array of private keys
   * @param privateKeys - Array of private keys (0x-prefixed hex strings)
   * @returns Array of corresponding addresses
   */
  public getPubkeysFromSecrets(privateKeys: string[]): string[] {
    return privateKeys.map(pk => {
      try {
        const account = privateKeyToAccount(pk as `0x${string}`);
        return account.address;
      } catch (error) {
        this.runtime.logger.error(`Error deriving address from private key: ${error}`);
        return '';
      }
    }).filter(addr => addr !== '');
  }

  /**
   * Detects and extracts EVM addresses from a text string
   * @param input - Text to search for addresses
   * @param options - Optional configuration
   * @returns Array of detected addresses (0x-prefixed)
   */
  public detectPubkeysFromString(input: string, options?: any): string[] {
    // EVM addresses are 0x followed by 40 hex characters
    const addressRegex = /0x[a-fA-F0-9]{40}/g;
    const matches = input.match(addressRegex) || [];

    // Validate and deduplicate
    const validAddresses = matches.filter(addr => isAddress(addr));
    return [...new Set(validAddresses)];
  }

  /**
   * Detects and extracts private keys from a text string
   * @param input - Text to search for private keys
   * @returns Array of detected keys with format information
   */
  public detectPrivateKeysFromString(input: string): Array<{ key: string, format: string }> {
    const detected: Array<{ key: string, format: string }> = [];

    // EVM private keys are 0x followed by 64 hex characters (32 bytes)
    const hexKeyRegex = /0x[a-fA-F0-9]{64}/g;
    const hexMatches = input.match(hexKeyRegex) || [];

    for (const key of hexMatches) {
      try {
        // Verify it's a valid private key by trying to create an account
        privateKeyToAccount(key as `0x${string}`);
        detected.push({ key, format: 'hex' });
      } catch (error) {
        // Not a valid private key
      }
    }

    return detected;
  }

  /**
   * Validates whether a string is a valid EVM address
   * @param publicKey - Address to validate
   * @returns True if valid address
   */
  public isValidAddress(publicKey: string): boolean {
    return isAddress(publicKey);
  }

  /**
   * Validates multiple addresses (batch operation)
   * @param publicKeys - Array of addresses to validate
   * @returns Array of validation results (same order as input)
   */
  public AreValidAddresses(publicKeys: string[]): boolean[] {
    return publicKeys.map(addr => isAddress(addr));
  }

  /**
   * Determines the type of each address
   * For EVM, we distinguish between EOA (wallet) and Contract
   * @param publicKeys - Array of addresses to check
   * @returns Map of address to type
   */
  public async getAddressesTypes(publicKeys: string[]): Promise<Record<string, string>> {
    const types: Record<string, string> = {};

    if (!this.publicClient) {
      // Fallback if no client available
      for (const addr of publicKeys) {
        types[addr] = 'Unknown';
      }
      return types;
    }

    await Promise.all(
      publicKeys.map(async (addr) => {
        try {
          const code = await this.publicClient.getBytecode({ address: addr as Address });
          types[addr] = code && code !== '0x' ? 'Contract' : 'Wallet';
        } catch (error) {
          types[addr] = 'Unknown';
        }
      })
    );

    return types;
  }

  /**
   * Signs multiple messages with their respective private keys
   * @param requests - Array of signing requests
   * @returns Array of signatures with public keys
   */
  public async signMessages(
    requests: Array<{ privateKey: string; message: string }>
  ): Promise<Array<{ signature: string; publicKey: string }>> {
    const results = await Promise.all(
      requests.map(async ({ privateKey, message }) => {
        try {
          const account = privateKeyToAccount(privateKey as `0x${string}`);
          // For EVM, we use personal_sign format
          const signature = await account.signMessage({ message });
          return {
            signature: signature as string,
            publicKey: account.address,
          };
        } catch (error) {
          this.runtime.logger.error(`Error signing message: ${error}`);
          throw error;
        }
      })
    );
    return results;
  }

  /**
   * Verifies a message signature
   * @param publicKey - Public key (address) that allegedly signed the message
   * @param message - Original message that was signed
   * @param signature - Signature to verify
   * @returns True if signature is valid
   */
  public async verifySignature(publicKey: string, message: string, signature: string): Promise<boolean> {
    try {
      const valid = await verifyMessage({
        address: publicKey as Address,
        message,
        signature: signature as `0x${string}`,
      });
      return valid;
    } catch (error) {
      this.runtime.logger.error(`Error verifying signature: ${error}`);
      return false;
    }
  }

  /**
   * Gets token balances for multiple wallets and tokens (batch operation)
   * Returns the cross-product: each wallet × each token
   * 
   * Optimization: Uses JSON-RPC batching via viem's batch transport
   * - Multiple calls issued via Promise.all are automatically batched
   * - Transport combines them into a single HTTP request
   * - Example: 50 balance calls = 1 HTTP request instead of 50
   * 
   * @param publicKeys - Array of wallet addresses
   * @param caipAssetIds - Array of CAIP asset identifiers
   * @returns Array of balance records
   */
  public async getBalances(
    publicKeys: string[],
    caipAssetIds: string[]
  ): Promise<Array<{
    caipAssetId: string;
    publicKey: string;
    symbol: string;
    name: string;
    decimals: number;
    balance: string;
    uiAmount: string;
    priceUsd?: string;
    valueUsd?: string;
  }>> {
    // Build all balance queries for parallel execution
    const balanceQueries: Array<{
      publicKey: string;
      caipAssetId: string;
      chain: string;
      tokenAddress: string;
    }> = [];

    for (const publicKey of publicKeys) {
      for (const caipAssetId of caipAssetIds) {
        try {
          const { chain, tokenAddress } = this.parseCaipAssetId(caipAssetId);
          balanceQueries.push({ publicKey, caipAssetId, chain, tokenAddress });
        } catch (error) {
          this.runtime.logger.error(`Error parsing CAIP asset ID ${caipAssetId}: ${error}`);
        }
      }
    }

    // Execute all balance queries in parallel using Promise.all
    const balanceResults = await Promise.allSettled(
      balanceQueries.map(async ({ publicKey, caipAssetId, chain, tokenAddress }) => {
        if (tokenAddress === 'native') {
          // Native token balance
          const balance = await this.publicClient.getBalance({
            address: publicKey as Address
          });

          return {
            caipAssetId,
            publicKey,
            symbol: this.getNativeSymbol(chain),
            name: this.getNativeName(chain),
            decimals: 18,
            balance: balance.toString(),
            uiAmount: formatUnits(balance, 18),
          };
        } else {
          // ERC20 token balance - would use Multicall3 for efficiency
          // TODO: Implement getERC20BalancesViaMulticall() to batch 100+ token reads into 1 RPC call
          this.runtime.logger.warn(`ERC20 balance queries not yet fully implemented for ${caipAssetId}`);
          return null;
        }
      })
    );

    // Filter out errors and null results
    const balances = balanceResults
      .filter((result): result is PromiseFulfilledResult<any> =>
        result.status === 'fulfilled' && result.value !== null
      )
      .map(result => result.value);

    // Log any errors
    balanceResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        const query = balanceQueries[index];
        this.runtime.logger.error(
          `Error getting balance for ${query.publicKey} / ${query.caipAssetId}: ${result.reason}`
        );
      }
    });

    return balances;
  }

  /**
   * Gets complete portfolio for multiple wallets
   * Uses Promise.all for parallel RPC calls to avoid N+1 queries
   * @param publicKeys - Array of wallet addresses
   * @returns Array of portfolio records
   */
  public async getPortfolio(publicKeys: string[]): Promise<Array<{
    chain: string;
    publicKey: string;
    nativeBalance: {
      caipAssetId: string;
      symbol: string;
      balance: string;
      uiAmount: string;
      valueUsd?: string;
    };
    tokens: Array<any>;
    totalValueUsd?: string;
    lastUpdated?: number;
  }>> {
    // Determine chain info once
    const chain = this.publicClient.chain?.name || 'ethereum';
    const chainId = this.publicClient.chain?.id || 1;

    // Execute all balance queries in parallel
    const portfolioResults = await Promise.allSettled(
      publicKeys.map(async (publicKey) => {
        const balance = await this.publicClient.getBalance({
          address: publicKey as Address
        });

        return {
          chain,
          publicKey,
          nativeBalance: {
            caipAssetId: `eip155:${chainId}/slip44:60`,
            symbol: this.getNativeSymbol(chain),
            balance: balance.toString(),
            uiAmount: formatUnits(balance, 18),
          },
          tokens: [], // Would need to query token contracts using multicall
          lastUpdated: Date.now(),
        };
      })
    );

    // Filter successful results and log errors
    const portfolios: Array<any> = [];
    portfolioResults.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        portfolios.push(result.value);
      } else {
        this.runtime.logger.error(
          `Error getting portfolio for ${publicKeys[index]}: ${result.reason}`
        );
      }
    });

    return portfolios;
  }

  /**
   * Executes multiple token transfers (batch operation)
   * @param params - Array of transfer requests
   * @returns Array of transfer results
   */
  public async transfer(
    params: Array<{
      from: string;
      to: string;
      amount: string;
      caipAssetId: string;
    }>
  ): Promise<Array<{
    success: boolean;
    txHash?: string;
    error?: string;
    chain?: string;
    from?: string;
    to?: string;
    caipAssetId?: string;
  }>> {
    const results: Array<any> = [];

    for (const { from, to, amount, caipAssetId } of params) {
      try {
        const { chain, tokenAddress } = this.parseCaipAssetId(caipAssetId);
        const account = privateKeyToAccount(from as `0x${string}`);

        if (tokenAddress === 'native') {
          // Native token transfer
          if (!this.walletProvider) {
            throw new Error('Wallet provider not initialized');
          }

          const walletClient = this.walletProvider.getWalletClient(chain as SupportedChain);

          const hash = await walletClient.sendTransaction({
            to: to as Address,
            value: BigInt(amount),
          } as any);

          results.push({
            success: true,
            txHash: hash,
            chain,
            from: account.address,
            to,
            caipAssetId,
          });
        } else {
          // ERC20 transfer - would need token contract interaction
          throw new Error('ERC20 transfers not yet implemented');
        }
      } catch (error: any) {
        results.push({
          success: false,
          error: error.message,
          caipAssetId,
        });
      }
    }

    return results;
  }

  /**
   * Registers a swap/DEX provider to execute swaps
   * @param provider - The exchange/DEX provider to register
   * @returns The ID assigned to the registered provider
   */
  public async registerExchange(provider: any): Promise<number> {
    const id = Object.values(this.exchangeRegistry).length + 1;
    this.runtime.logger.success(`Registered ${provider.name} as EVM exchange #${id}`);
    this.exchangeRegistry[id] = provider;
    return id;
  }

  /**
   * Lists all available exchanges/DEXs on EVM chains
   * @returns Array of available exchanges
   */
  public async listExchanges(): Promise<Array<{
    id: number;
    name: string;
    chain: string;
    [key: string]: any;
  }>> {
    // Return registered exchanges
    return Object.entries(this.exchangeRegistry).map(([id, exchange]) => ({
      id: parseInt(id),
      ...exchange,
    }));
  }

  /**
   * Gets a registered exchange by ID
   * @param exchangeId - The exchange ID
   * @returns The exchange provider or undefined
   */
  public getExchange(exchangeId: number): any {
    return this.exchangeRegistry[exchangeId];
  }

  /**
   * Selects the best exchange for trading
   * @returns Exchange ID
   */
  public async selectExchange(): Promise<number> {
    // Simple implementation - return first exchange or default
    const exchanges = await this.listExchanges();
    return exchanges.length > 0 ? exchanges[0].id : 0;
  }

  /**
   * Executes a swap on a specific exchange
   * @param exchangeId - ID of exchange to use
   * @param params - Exchange-specific swap parameters
   * @returns Swap result
   * 
   * @example
   * // After registering Uniswap plugin:
   * const result = await evmService.doSwapOnExchange(1, {
   *   fromToken: '0xA0b86991...', // USDC
   *   toToken: '0x6B175474...', // DAI
   *   amount: '1000000000', // 1000 USDC
   *   slippage: 0.5
   * });
   */
  public async doSwapOnExchange(exchangeId: number, params: any): Promise<any> {
    const exchange = this.getExchange(exchangeId);
    if (!exchange) {
      throw new Error(`Exchange ${exchangeId} not found. Available exchanges: ${Object.keys(this.exchangeRegistry).join(', ') || 'none'}`);
    }

    // Delegate to exchange-specific implementation
    if (typeof exchange.executeSwap === 'function') {
      return await exchange.executeSwap(params);
    }

    throw new Error(`Exchange ${exchange.name || exchangeId} does not support swaps`);
  }

  /**
   * Generic Multicall3 batch executor for contract calls
   * 
   * Multicall3 is deployed at 0xcA11bde05977b3631167028862bE2a173976CA11 on most chains.
   * 
   * Benefits:
   * - 100+ contract reads → 1 on-chain call → 1 RPC request
   * - Dramatically reduces RPC usage
   * - Fails gracefully if individual calls fail
   * 
   * @param items - Array of items to process
   * @param encodeFn - Functor that encodes each item into callData
   * @param decodeFn - Functor that decodes returnData for each item
   * @returns Array of results with success status
   * 
   * @example Get ERC20 balances
   * ```typescript
   * const balances = await this.multicallBatch(
   *   walletTokenPairs,
   *   (item) => ({
   *     target: item.token as Address,
   *     callData: encodeFunctionData({
   *       abi: ERC20_ABI,
   *       functionName: 'balanceOf',
   *       args: [item.wallet as Address]
   *     })
   *   }),
   *   (item, returnData) => ({
   *     ...item,
   *     balance: decodeFunctionResult({
   *       abi: ERC20_ABI,
   *       functionName: 'balanceOf',
   *       data: returnData
   *     })
   *   })
   * );
   * ```
   * 
   * @example Get ERC20 decimals
   * ```typescript
   * const decimals = await this.multicallBatch(
   *   tokens,
   *   (token) => ({
   *     target: token as Address,
   *     callData: encodeFunctionData({
   *       abi: ERC20_ABI,
   *       functionName: 'decimals',
   *       args: []
   *     })
   *   }),
   *   (token, returnData) => ({
   *     token,
   *     decimals: Number(decodeFunctionResult({
   *       abi: ERC20_ABI,
   *       functionName: 'decimals',
   *       data: returnData
   *     }))
   *   })
   * );
   * ```
   */
  private async multicallBatch<TItem, TResult>(
    items: TItem[],
    encodeFn: (item: TItem) => { target: Address; callData: `0x${string}` },
    decodeFn: (item: TItem, returnData: `0x${string}`) => TResult
  ): Promise<Array<{ result: TResult | null; success: boolean }>> {
    if (items.length === 0) {
      return [];
    }

    // Multicall3 contract address (deployed on most EVM chains)
    const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;

    // Multicall3 ABI for aggregate3 function
    const MULTICALL3_ABI = [
      {
        inputs: [
          {
            components: [
              { name: 'target', type: 'address' },
              { name: 'allowFailure', type: 'bool' },
              { name: 'callData', type: 'bytes' },
            ],
            name: 'calls',
            type: 'tuple[]',
          },
        ],
        name: 'aggregate3',
        outputs: [
          {
            components: [
              { name: 'success', type: 'bool' },
              { name: 'returnData', type: 'bytes' },
            ],
            name: 'returnData',
            type: 'tuple[]',
          },
        ],
        stateMutability: 'payable',
        type: 'function',
      },
    ] as const;

    try {
      // Build multicall calls using the encode functor
      const calls = items.map((item) => {
        const { target, callData } = encodeFn(item);
        return {
          target,
          allowFailure: true, // Don't revert entire batch if one call fails
          callData,
        };
      });

      // Execute all calls in a single on-chain transaction via Multicall3
      this.runtime.logger.debug(`Executing Multicall3 batch: ${calls.length} calls`);
      const results = (await this.publicClient.readContract({
        address: MULTICALL3_ADDRESS,
        abi: MULTICALL3_ABI,
        functionName: 'aggregate3',
        args: [calls],
      })) as Array<{ success: boolean; returnData: `0x${string}` }>;

      // Decode results using the decode functor
      const decoded = results.map((result: any, index: number) => {
        const item = items[index];

        if (!result.success || !result.returnData) {
          return {
            result: null,
            success: false,
          };
        }

        try {
          const decodedResult = decodeFn(item, result.returnData);
          return {
            result: decodedResult,
            success: true,
          };
        } catch (decodeError) {
          this.runtime.logger.error(
            `Failed to decode result at index ${index}: ${String(decodeError)}`
          );
          return {
            result: null,
            success: false,
          };
        }
      });

      const successCount = decoded.filter((d: any) => d.success).length;
      this.runtime.logger.debug(
        `Multicall3 completed: ${successCount}/${decoded.length} successful`
      );

      return decoded;

    } catch (error) {
      this.runtime.logger.error(`Multicall3 batch failed: ${String(error)}`);
      // Fallback: return all as failed
      return items.map(() => ({
        result: null,
        success: false,
      }));
    }
  }

  /**
   * Use Multicall3 to batch ERC20 balance queries into a single RPC call
   * 
   * @param walletTokenPairs - Array of {wallet, token} pairs
   * @returns Array of balance results
   * 
   * @example
   * const results = await this.getERC20BalancesViaMulticall([
   *   { wallet: '0x123...', token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' }, // USDC
   *   { wallet: '0x456...', token: '0x6B175474E89094C44Da98b954EedeAC495271d0F' }, // DAI
   * ]);
   */
  private async getERC20BalancesViaMulticall(
    walletTokenPairs: Array<{ wallet: string; token: string }>
  ): Promise<Array<{ wallet: string; token: string; balance: bigint; success: boolean }>> {
    // ERC20 balanceOf ABI
    const ERC20_BALANCE_ABI = [
      {
        inputs: [{ name: 'account', type: 'address' }],
        name: 'balanceOf',
        outputs: [{ name: '', type: 'uint256' }],
        stateMutability: 'view',
        type: 'function',
      },
    ] as const;

    // Use the generic multicall with functors for encoding and decoding
    const results = await this.multicallBatch(
      walletTokenPairs,
      // Encode functor: how to encode each balance query
      (item) => ({
        target: item.token as Address,
        callData: encodeFunctionData({
          abi: ERC20_BALANCE_ABI,
          functionName: 'balanceOf',
          args: [item.wallet as Address],
        }),
      }),
      // Decode functor: how to decode each balance result
      (item, returnData) => {
        const balance = decodeFunctionResult({
          abi: ERC20_BALANCE_ABI,
          functionName: 'balanceOf',
          data: returnData,
        }) as bigint;

        return {
          wallet: item.wallet,
          token: item.token,
          balance,
        };
      }
    );

    // Map to the expected format
    return results.map((r) => ({
      wallet: r.result?.wallet || '',
      token: r.result?.token || '',
      balance: r.result?.balance || 0n,
      success: r.success,
    }));
  }

  /**
   * Build a complete chainId -> chain name mapping from viem's chain registry
   * @returns Map of chainId to viem chain key name
   */
  private static buildChainIdMap(): Map<number, string> {
    const chainIdMap = new Map<number, string>();

    // Iterate through all chains exported by viem
    for (const [chainKey, chain] of Object.entries(viemChains)) {
      if (chain && typeof chain === 'object' && 'id' in chain) {
        chainIdMap.set((chain as Chain).id, chainKey);
      }
    }

    return chainIdMap;
  }

  // Static chain map - built once on class load
  private static readonly CHAIN_ID_MAP = EVMService.buildChainIdMap();

  /**
   * Get viem Chain object by chain ID
   * @param chainId - The numeric chain ID (e.g., 1 for mainnet, 8453 for base)
   * @returns viem Chain object or null if not found
   */
  public static getChainById(chainId: number): Chain | null {
    const chainKey = EVMService.CHAIN_ID_MAP.get(chainId);
    if (!chainKey) return null;

    const chain = (viemChains as any)[chainKey];
    return chain && typeof chain === 'object' && 'id' in chain ? chain : null;
  }

  /**
   * Get viem Chain object by chain name
   * @param chainName - The chain name (e.g., 'mainnet', 'base', 'optimism')
   * @returns viem Chain object or null if not found
   */
  public static getChainByName(chainName: string): Chain | null {
    const chain = (viemChains as any)[chainName];
    return chain && typeof chain === 'object' && 'id' in chain ? chain : null;
  }

  /**
   * Get all available chain IDs and names
   * @returns Array of {chainId, chainName, name, nativeCurrency}
   */
  public static getAllChains(): Array<{
    chainId: number;
    chainKey: string;
    name: string;
    nativeCurrency: { name: string; symbol: string; decimals: number };
  }> {
    const chains: Array<any> = [];

    for (const [chainId, chainKey] of EVMService.CHAIN_ID_MAP.entries()) {
      const chain = (viemChains as any)[chainKey] as Chain;
      if (chain) {
        chains.push({
          chainId,
          chainKey,
          name: chain.name,
          nativeCurrency: chain.nativeCurrency,
        });
      }
    }

    return chains.sort((a, b) => a.chainId - b.chainId);
  }

  /**
   * Helper method to parse CAIP asset ID
   * Format: "eip155:<chainId>/erc20:<tokenAddress>" or "eip155:<chainId>/slip44:60" for native
   * 
   * Now uses viem's complete chain registry instead of hardcoded map
   */
  private parseCaipAssetId(caipAssetId: string): { chain: string; tokenAddress: string } {
    const parts = caipAssetId.split('/');
    if (parts.length !== 2) {
      throw new Error(`Invalid CAIP asset ID: ${caipAssetId}`);
    }

    const [chainPart, assetPart] = parts;
    const chainIdStr = chainPart.split(':')[1];
    const chainId = parseInt(chainIdStr, 10);
    const tokenAddress = assetPart.includes('native') || assetPart.includes('slip44')
      ? 'native'
      : assetPart.split(':')[1];

    // Look up chain name from viem's registry
    const chainKey = EVMService.CHAIN_ID_MAP.get(chainId);

    return {
      chain: chainKey || 'mainnet', // Fallback to mainnet if unknown
      tokenAddress,
    };
  }

  /**
   * Helper to get native symbol for a chain
   * Now uses viem chain objects instead of hardcoded map
   */
  private getNativeSymbol(chainKey: string): string {
    const chain = EVMService.getChainByName(chainKey);
    return chain?.nativeCurrency?.symbol || 'ETH';
  }

  /**
   * Helper to get native name for a chain
   * Now uses viem chain objects instead of hardcoded map
   */
  private getNativeName(chainKey: string): string {
    const chain = EVMService.getChainByName(chainKey);
    return chain?.nativeCurrency?.name || 'Ether';
  }

  async stop(): Promise<void> {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    this.runtime.logger.log('EVM service shutdown');
  }

  async refreshWalletData(): Promise<void> {
    try {
      if (!this.walletProvider) {
        this.walletProvider = await initWalletProvider(this.runtime);
      }

      const address = this.walletProvider.getAddress();
      const balances = await this.walletProvider.getWalletBalances();

      // Format balances for all chains
      const chainDetails = Object.entries(balances)
        .map(([chainName, balance]) => {
          try {
            const chain = this.walletProvider!.getChainConfigs(chainName as SupportedChain);
            return {
              chainName,
              balance,
              symbol: chain.nativeCurrency.symbol,
              chainId: chain.id,
              name: chain.name,
            };
          } catch (error) {
            this.runtime.logger.error(`Error formatting chain ${chainName}:`, String(error));
            return null;
          }
        })
        .filter(Boolean);

      const walletData: EVMWalletData = {
        address,
        chains: chainDetails as EVMWalletData['chains'],
        timestamp: Date.now(),
      };

      // Cache the wallet data
      await this.runtime.setCache(EVM_WALLET_DATA_CACHE_KEY, walletData);
      this.lastRefreshTimestamp = walletData.timestamp;

      this.runtime.logger.log(
        'EVM wallet data refreshed for chains:',
        chainDetails.map((c) => c?.chainName).join(', ')
      );
    } catch (error) {
      this.runtime.logger.error('Error refreshing EVM wallet data:', String(error));
    }
  }

  async getCachedData(): Promise<EVMWalletData | undefined> {
    try {
      const cachedData = (await this.runtime.getCache(EVM_WALLET_DATA_CACHE_KEY)) as EVMWalletData | undefined;

      const now = Date.now();
      // If data is stale or doesn't exist, refresh it
      if (!cachedData || now - cachedData.timestamp > CACHE_REFRESH_INTERVAL_MS) {
        this.runtime.logger.log('EVM wallet data is stale, refreshing...');
        await this.refreshWalletData();
        const refreshedData = (await this.runtime.getCache(EVM_WALLET_DATA_CACHE_KEY)) as EVMWalletData | undefined;
        return refreshedData || undefined;
      }

      return cachedData;
    } catch (error) {
      this.runtime.logger.error('Error getting cached EVM wallet data:', String(error));
      return undefined;
    }
  }

  async forceUpdate(): Promise<EVMWalletData | undefined> {
    await this.refreshWalletData();
    return this.getCachedData();
  }

  // ========================================
  // Static Methods
  // ========================================

  static async start(runtime: IAgentRuntime): Promise<EVMService> {
    runtime.logger.log('Initializing EVMService');

    const evmService = new EVMService(runtime);

    // Initialize wallet provider
    evmService.walletProvider = await initWalletProvider(runtime);

    // Fetch data immediately on initialization
    await evmService.refreshWalletData();

    // Set up refresh interval
    if (evmService.refreshInterval) {
      clearInterval(evmService.refreshInterval);
    }

    evmService.refreshInterval = setInterval(
      () => evmService.refreshWalletData(),
      CACHE_REFRESH_INTERVAL_MS
    );

    runtime.logger.log('EVM service initialized');
    return evmService;
  }

  static async stop(runtime: IAgentRuntime) {
    const service = runtime.getService(EVM_SERVICE_NAME);
    if (!service) {
      runtime.logger.error('EVMService not found');
      return;
    }
    await service.stop();
  }
}
