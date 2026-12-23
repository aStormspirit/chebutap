// Правила обмена купленных алмазов на FDFI. Игра получает их от сервера, второй копии нет.

/** 1 алмаз = 0,4 FDFI, у токена 9 знаков. Выше 0,5 FDFI обмен убыточен при продаже 52 FDFI за 1 USDT. */
export const UNITS_PER_GEM = 400_000_000;
export const MIN_GEMS = 50;
/** Telegram может вернуть звёзды покупателю за счёт игры, а отправленные токены уже не забрать. */
export const HOLD_DAYS = 21;

export type Network = 'testnet' | 'mainnet';

/**
 * GEM_EXCHANGE_NETWORK: нет — обмен закрыт; testnet — только для GEM_EXCHANGE_TESTERS (Telegram ID через запятую)
 * и без ожидания; mainnet — для всех.
 */
export function exchangeRules(telegramId: number): { network: Network; holdDays: number } | null {
  const network = Deno.env.get('GEM_EXCHANGE_NETWORK');
  if (network === 'mainnet') return { network, holdDays: HOLD_DAYS };
  if (network !== 'testnet') return null;
  const testers = (Deno.env.get('GEM_EXCHANGE_TESTERS') ?? '').split(',').map((id) => id.trim());
  return testers.includes(String(telegramId)) ? { network, holdDays: 0 } : null;
}
