import type { SendTransactionRequest, TonConnectUI } from '@tonconnect/ui-react';
import { isWalletInfoRemote } from '@tonconnect/ui-react';
import { WebApp } from './telegram';

/** Asks the connected wallet to sign. Inside Telegram the wallet Mini App is opened by Telegram itself, as in connectTelegramWallet. */
export async function sendWalletTransaction(ui: TonConnectUI, request: SendTransactionRequest, signal: AbortSignal) {
  const appName = ui.wallet?.device.appName.toLowerCase();
  if (WebApp.initData || WebApp.platform !== 'unknown') {
    const wallets = await ui.connector.getWallets();
    const wallet = wallets.find((item) => [item.appName, item.name].some((name) => name.toLowerCase() === appName));
    if (wallet && isWalletInfoRemote(wallet) && new URL(wallet.universalLink).hostname === 't.me') {
      const link = new URL(wallet.universalLink);
      if (link.searchParams.has('attach')) {
        link.searchParams.delete('attach');
        link.pathname += '/start';
      }
      link.searchParams.set('startapp', 'tonconnect-ret__back');
      return ui.connector.sendTransaction(request, {
        signal,
        onRequestSent: () => WebApp.openTelegramLink(link.toString()),
      });
    }
  }
  return ui.sendTransaction(request, { modals: ['before'], notifications: [] });
}
