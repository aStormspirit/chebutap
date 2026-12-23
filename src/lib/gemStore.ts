import { useCallback, useEffect, useRef, useState } from 'react';
import type { GemPack } from '../data/content';
import type { GameStore } from '../store/gameStore';
import { isLocalSaveOfAnotherPlayer } from './cloudSave';
import { WebApp } from './telegram';

/**
 * Покупка алмазов за Telegram Stars (Edge Functions `gem-store` и `bot-webhook`).
 *
 * Статус окна оплаты ничего не начисляет: он только подсказывает, когда спросить сервер.
 * Сервер отвечает, сколько алмазов куплено всего; игра добавляет разницу с уже выданными
 * (`syncPaidGems`), поэтому один платёж не может начислиться дважды.
 */

const GEM_STORE_URL =
  (import.meta.env.VITE_GEM_STORE_URL as string | undefined)?.trim() ||
  'https://zpcwafdgezfuqdurtodt.supabase.co/functions/v1/gem-store';

const REQUEST_TIMEOUT_MS = 15_000;
/** Pauses between the checks after a payment, about two minutes in total. */
const CONFIRM_DELAYS_MS = [0, 1000, 1500, 2000, 3000, 5000, 5000, 10_000, 15_000, 20_000, 30_000, 30_000];

export type GemPurchase =
  | { phase: 'idle' }
  /** The invoice is being created or is open in Telegram. */
  | { phase: 'paying'; packId: string }
  /** Telegram accepted the payment, the server has not confirmed it yet. */
  | { phase: 'waiting' }
  | { phase: 'done'; gems: number }
  | { phase: 'cancelled' | 'failed' | 'offline' | 'expired' | 'unavailable' };

/** Payments work only inside Telegram, where the player is known. */
export const canBuyGems = () => !!WebApp.initData && WebApp.isVersionAtLeast('6.1');

class StoreError extends Error {
  status: number;
  constructor(status: number) {
    super(`gem-store ${status}`);
    this.status = status;
  }
}

async function request<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch(GEM_STORE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initData: WebApp.initData, ...body }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new StoreError(res.status);
  return (await res.json()) as T;
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export function useGemPurchase(syncPaidGems: GameStore['syncPaidGems']) {
  const [purchase, setPurchase] = useState<GemPurchase>({ phase: 'idle' });
  const busy = useRef(false);
  const requestNo = useRef(0);
  const appliedNo = useRef(0);

  /** Ask the server for the total and credit the difference. Answers that arrive out of order are dropped. */
  const refresh = useCallback(async (): Promise<number> => {
    const no = ++requestNo.current;
    const { paidGems } = await request<{ paidGems: number }>({ action: 'total' });
    if (no > appliedNo.current && !isLocalSaveOfAnotherPlayer()) {
      appliedNo.current = no;
      syncPaidGems(paidGems);
    }
    return paidGems;
  }, [syncPaidGems]);

  // Purchases confirmed while the game was closed or hidden.
  useEffect(() => {
    if (!canBuyGems()) return;
    const check = () => {
      if (document.visibilityState === 'visible') void refresh().catch(() => undefined);
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [refresh]);

  const confirm = useCallback(
    async (before: number) => {
      setPurchase({ phase: 'waiting' });
      for (const delay of CONFIRM_DELAYS_MS) {
        await sleep(delay);
        try {
          const total = await refresh();
          if (total > before) {
            setPurchase({ phase: 'done', gems: total - before });
            return;
          }
        } catch {
          // Network error: the next check retries.
        }
      }
      // Not confirmed yet: the message stays, the gems come with a later check.
    },
    [refresh],
  );

  const buy = useCallback(
    async (pack: GemPack) => {
      if (busy.current || !canBuyGems()) return;
      busy.current = true;
      setPurchase({ phase: 'paying', packId: pack.id });
      try {
        const { url, paidGems } = await request<{ url: string; paidGems: number }>({ action: 'invoice', packId: pack.id });
        const status = await new Promise<string>((resolve) => WebApp.openInvoice(url, resolve));
        if (status === 'paid' || status === 'pending') await confirm(paidGems);
        else setPurchase({ phase: status === 'cancelled' ? 'cancelled' : 'failed' });
      } catch (e) {
        const status = e instanceof StoreError ? e.status : 0;
        setPurchase({ phase: status === 401 ? 'expired' : status >= 400 ? 'unavailable' : 'offline' });
      } finally {
        busy.current = false;
      }
    },
    [confirm],
  );

  /** Forget the last message; a payment in progress stays. */
  const dismiss = useCallback(() => {
    if (!busy.current) setPurchase({ phase: 'idle' });
  }, []);

  return { purchase, buy, dismiss, refresh };
}

export type GemStore = ReturnType<typeof useGemPurchase>;
