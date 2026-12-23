// Supabase Edge Function: покупка алмазов за Telegram Stars, сторона игры.
// { initData, action: 'total' } → { paidGems } — сколько алмазов игрок купил всего (без возвратов).
// { initData, action: 'invoice', packId } → { url, paidGems } — ссылка на счёт для WebApp.openInvoice.
// Оплату подтверждает только bot-webhook; эта функция ничего не начисляет.
// Секреты: TELEGRAM_BOT_TOKEN; TELEGRAM_WEBHOOK_SECRET и SUPPORT_CONTACT — без них продажа закрыта.

import { callRpc, CORS, json, verifyInitData } from '../_shared/telegram.ts';
import { encodeOrder, GEM_PACKS } from '../_shared/gemPacks.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  const botToken = Deno.env.get('TELEGRAM_BOT_TOKEN');
  if (!botToken) return json(500, { error: 'not_configured' });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'bad_json' });
  }
  const initData = String(body?.initData ?? '');
  if (!initData || initData.length > 4096) return json(400, { error: 'no_init_data' });
  const user = await verifyInitData(initData, botToken);
  if (!user) return json(401, { error: 'invalid_init_data' });
  if (body.action !== 'total' && body.action !== 'invoice') return json(400, { error: 'bad_action' });

  const total = await callRpc('paid_gems_total', { p_telegram_id: user.id });
  if (!total.ok) {
    console.error('paid_gems_total failed', total.status, await total.text());
    return json(502, { error: 'db_error' });
  }
  const paidGems = Number(await total.json());
  if (body.action === 'total') return json(200, { paidGems });

  const pack = GEM_PACKS.find((p) => p.id === body.packId);
  if (!pack) return json(400, { error: 'bad_pack' });
  if (!Deno.env.get('TELEGRAM_WEBHOOK_SECRET') || !Deno.env.get('SUPPORT_CONTACT')) {
    return json(503, { error: 'payments_not_configured' });
  }

  const res = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `${pack.gems} алмазов`,
      description: `${pack.gems} алмазов для игры «Нечебуреки». Начисляются сразу после оплаты.`,
      payload: encodeOrder({ packId: pack.id, gems: pack.gems, stars: pack.stars, userId: user.id }),
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: `${pack.gems} алмазов`, amount: pack.stars }],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || typeof data?.result !== 'string') {
    console.error('createInvoiceLink failed', res.status, data?.description);
    return json(502, { error: 'telegram_error' });
  }
  return json(200, { url: data.result, paidGems });
});
