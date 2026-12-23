import { WebApp } from './telegram';

/**
 * Обмен купленных алмазов на FDFI (Edge Function `gem-exchange`).
 * Правила и доступное количество приходят с сервера. Списание алмазов делает `gemStore.refresh`:
 * сервер вычитает заявку из суммы купленных алмазов, отказ возвращает их обратно.
 */

const GEM_EXCHANGE_URL =
  (import.meta.env.VITE_GEM_EXCHANGE_URL as string | undefined)?.trim() ||
  'https://zpcwafdgezfuqdurtodt.supabase.co/functions/v1/gem-exchange';

export type GemOrder = {
  id: number;
  gems: number;
  tokenUnits: string;
  wallet: string;
  status: 'pending' | 'sending' | 'paid' | 'rejected';
  finishedAt: string | null;
  /** Rejected because the stars were refunded, so the diamonds did not come back. */
  refunded: boolean;
};

export type GemExchangeInfo = {
  network: 'testnet' | 'mainnet';
  unitsPerGem: number;
  minGems: number;
  holdDays: number;
  available: number;
  next: { gems: number; at: string } | null;
  last: GemOrder | null;
};

async function request<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch(GEM_EXCHANGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initData: WebApp.initData, ...body }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`gem-exchange ${res.status}`);
  return (await res.json()) as T;
}

/** Null when the exchange is closed for this player. */
export async function fetchGemExchange(): Promise<GemExchangeInfo | null> {
  if (!WebApp.initData) return null;
  const info = await request<GemExchangeInfo & { enabled: boolean }>({ action: 'info' });
  return info.enabled ? info : null;
}

/** Repeating the call with the same `requestId` never creates a second order. */
export async function createGemExchange(order: { requestId: string; gems: number; wallet: string; network: string }) {
  return (await request<{ result: 'ok' | 'open_exists' | 'not_enough' }>({ action: 'create', ...order })).result;
}

export function newRequestId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
