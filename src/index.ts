export * from './actions/bridge';
export * from './actions/swap';
export * from './actions/transfer';
export * from './actions/getTokenInfo';
export * from './providers/wallet';
export * from './providers/get-balance';
export * from './service';
export * from './types';

import type { Plugin, IAgentRuntime } from '@elizaos/core';
import { bridgeAction } from './actions/bridge';
import { swapAction } from './actions/swap';
import { transferAction } from './actions/transfer';
import { getTokenInfoAction } from './actions/getTokenInfo';
import { evmWalletProvider } from './providers/wallet';
import { tokenBalanceProvider } from './providers/get-balance';
import { EVMService } from './service';

export const evmPlugin: Plugin = {
  name: 'evm',
  description: 'EVM blockchain(s) integration plugin',
  providers: [evmWalletProvider, tokenBalanceProvider],
  evaluators: [],
  services: [EVMService],
  actions: [
    transferAction, bridgeAction, swapAction, getTokenInfoAction,
  ],
  init: async (_, runtime: IAgentRuntime) => {

    const plugins = ((runtime as unknown) as { characterPlugins?: Plugin[] }).characterPlugins ?? [];
    const hasIntel = plugins.find(p => p.name === 'spartan-intel')

    if (hasIntel) {

      const p = runtime.getServiceLoadPromise('INTEL_CHAIN')
      if (p) {
        console.log('evm got INTEL_CHAIN promise')
        p.then( () => {
          console.log('evm INTEL_CHAIN LOADED')
          const traderChainService = runtime.getService('INTEL_CHAIN') as any;

          // we probably want to separate chains somehow
          // we can reuse the same keypair on different chains

          const meEth = {
            name: 'Eth services',
            chain: 'eth',
            service: EVMService.serviceType,
          };
          traderChainService.registerChain(meEth);

          const meBase = {
            name: 'Base services',
            chain: 'base',
            service: EVMService.serviceType,
          };
          traderChainService.registerChain(meBase);
        })
      } else {
        console.log('no INTEL_CHAIN in config')
      }

      /*
      new Promise<void>(async (resolve) => {
        resolve()
        runtime.logger.debug('plugin-evm - hasIntel')
        const asking = 'evm';
        const serviceType = 'TRADER_CHAIN';
        let traderChainService = runtime.getService(serviceType) as any;
        while (!traderChainService) {
          console.log(asking, 'waiting for', serviceType, 'service...');
          traderChainService = runtime.getService(serviceType) as any;
          if (!traderChainService) {
            await new Promise((waitResolve) => setTimeout(waitResolve, 1000));
          } else {
            console.log(asking, 'Acquired', serviceType, 'service...');
          }
        }
        const meEth = {
          name: 'Eth services',
          chain: 'eth',
          service: EVMService.serviceType,
        };
        traderChainService.registerChain(meEth);

        const meBase = {
          name: 'Base services',
          chain: 'base',
          service: EVMService.serviceType,
        };
        traderChainService.registerChain(meBase);
      })
      */
    }
  },
};

export default evmPlugin;
