// Supabase Edge Function: сообщения бота от Telegram (setWebhook → supabase/setup-payments.ps1).
// - pre_checkout_query — разрешить или отклонить оплату (ответ нужен за 10 секунд);
// - successful_payment — записать оплату, только после этого игра начислит алмазы;
// - refunded_payment — отметить возврат;
// - /terms, /support, /paysupport — условия и помощь, их требует Telegram;
// - /refund <номер платежа> — вернуть звёзды, только от владельца (OWNER_TELEGRAM_ID).
// Ответ не 2xx = Telegram пришлёт сообщение ещё раз, поэтому оплата не теряется при сбое базы.
// Секреты: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, SUPPORT_CONTACT, OWNER_TELEGRAM_ID (необязательно).

import { callRpc, json } from '../_shared/telegram.ts';
import { HOLD_DAYS } from '../_shared/gemExchange.ts';
import { decodeOrder } from '../_shared/gemPacks.ts';

type Payment = {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  telegram_payment_charge_id: string;
};
type Update = {
  pre_checkout_query?: { id: string; from: { id: number }; currency: string; total_amount: number; invoice_payload: string };
  message?: {
    chat: { id: number; type: string };
    from?: { id: number };
    text?: string;
    successful_payment?: Payment;
    refunded_payment?: Payment;
  };
};

// Пока обмен в тестовой сети, игрокам он недоступен и условия прежние.
const TERMS = [
  'Условия покупки алмазов',
  '',
  Deno.env.get('GEM_EXCHANGE_NETWORK') === 'mainnet'
    ? `• Алмазы — игровая валюта «Нечебуреков». Купленные за звёзды можно обменять на токены FDFI через ${HOLD_DAYS} день после покупки. Обмен окончательный: звёзды за обменянные алмазы не возвращаются.`
    : '• Алмазы — игровая валюта «Нечебуреков». Их можно тратить только в игре, обменять на деньги нельзя.',
  '• Оплата проходит в звёздах Telegram. Алмазы начисляются после подтверждения оплаты.',
  '• Если алмазы не пришли или вы хотите вернуть покупку, напишите /paysupport. При возврате купленные алмазы списываются.',
].join('\n');

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const botToken = Deno.env.get('TELEGRAM_BOT_TOKEN');
  const secret = Deno.env.get('TELEGRAM_WEBHOOK_SECRET');
  if (!botToken || !secret) return json(500, { error: 'not_configured' });
  if (!safeEqual(req.headers.get('x-telegram-bot-api-secret-token') ?? '', secret)) {
    return json(401, { error: 'unauthorized' });
  }

  const bot = async (method: string, body: Record<string, unknown>) => {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) console.error(`${method} failed`, res.status, data?.description);
    return { ok: res.ok, error: String(data?.description ?? '') };
  };

  let update: Update;
  try {
    update = await req.json();
  } catch {
    return json(400, { error: 'bad_json' });
  }

  const query = update.pre_checkout_query;
  if (query) {
    const order = decodeOrder(query.invoice_payload);
    const valid =
      order !== null &&
      query.currency === 'XTR' &&
      query.total_amount === order.stars &&
      query.from.id === order.userId;
    // Не берём звёзды, если база сейчас не отвечает и записать оплату некуда. Отрицательный баланс — звёзды за
    // обменянные на FDFI алмазы вернулись покупателю: новая покупка ушла бы в этот долг, а не игроку.
    const balance = valid
      ? await callRpc('gem_balance', { p_telegram_id: order.userId }).then((r) => (r.ok ? r.json() : null), () => null)
      : null;
    const inDebt = balance !== null && Number(balance) < 0;
    const allowed = balance !== null && !inDebt;
    const answer = await bot('answerPreCheckoutQuery', {
      pre_checkout_query_id: query.id,
      ok: allowed,
      ...(allowed
        ? {}
        : {
            error_message: !valid
              ? 'Счёт устарел. Откройте покупку в игре заново.'
              : inDebt
                ? 'Покупка недоступна: за обменянные на FDFI алмазы были возвращены звёзды. Напишите боту /paysupport.'
                : 'Магазин временно недоступен. Попробуйте позже.',
          }),
    });
    return json(200, { ok: answer.ok });
  }

  const message = update.message;
  if (!message) return json(200, { ok: true });

  const paid = message.successful_payment;
  if (paid) {
    const order = decodeOrder(paid.invoice_payload);
    if (!order || paid.currency !== 'XTR') {
      console.error('unknown payment', paid.telegram_payment_charge_id, paid.invoice_payload);
      return json(200, { ok: true });
    }
    const res = await callRpc('record_star_payment', {
      p_charge_id: paid.telegram_payment_charge_id,
      p_telegram_id: order.userId,
      p_pack_id: order.packId,
      p_gems: order.gems,
      p_stars: paid.total_amount,
    });
    if (!res.ok) {
      console.error('record_star_payment failed', paid.telegram_payment_charge_id, res.status, await res.text());
      return json(502, { error: 'db_error' });
    }
    return json(200, { ok: true });
  }

  const markRefunded = async (chargeId: string) => {
    const res = await callRpc('mark_star_payment_refunded', { p_charge_id: chargeId });
    if (!res.ok) {
      console.error('mark_star_payment_refunded failed', chargeId, res.status, await res.text());
      return false;
    }
    if ((await res.json()) !== true) console.error('refund of unknown payment', chargeId);
    return true;
  };

  if (message.refunded_payment) {
    const ok = await markRefunded(message.refunded_payment.telegram_payment_charge_id);
    return ok ? json(200, { ok: true }) : json(502, { error: 'db_error' });
  }

  if (message.chat.type !== 'private') return json(200, { ok: true });
  const [rawCommand = '', arg = ''] = (message.text ?? '').trim().split(/\s+/);
  const command = rawCommand.split('@')[0];
  const reply = (text: string) => bot('sendMessage', { chat_id: message.chat.id, text });

  if (command === '/terms') {
    await reply(TERMS);
  } else if (command === '/support' || command === '/paysupport') {
    const contact = Deno.env.get('SUPPORT_CONTACT') ?? '';
    await reply(
      `Помощь с игрой и оплатой: ${contact}\n\nНапишите, что случилось, дату покупки и сколько звёзд списано. ` +
        'Поддержка Telegram с покупками в игре не помогает, обращайтесь к нам.',
    );
  } else if (command === '/refund') {
    const owner = Deno.env.get('OWNER_TELEGRAM_ID');
    if (!owner || String(message.from?.id) !== owner) return json(200, { ok: true });
    const found = arg ? await callRpc('get_star_payment', { p_charge_id: arg }) : null;
    if (found && !found.ok) {
      await reply('База не отвечает. Звёзды не возвращены, повторите позже.');
      return json(200, { ok: true });
    }
    const payment = found ? await found.json() : null;
    if (!payment) {
      await reply('Такого платежа нет. Напишите: /refund номер_платежа');
    } else if (payment.refunded) {
      await reply('Этот платёж уже возвращён.');
    } else if (payment.exchanged) {
      await reply('Алмазы из этой покупки обменяны на FDFI или ждут выплаты, возврат остановлен. Если заявка ещё не выплачена, сначала отклоните её в меню владельца.');
    } else {
      const refund = await bot('refundStarPayment', { user_id: payment.telegram_id, telegram_payment_charge_id: arg });
      if (!refund.ok && !refund.error.includes('CHARGE_ALREADY_REFUNDED')) {
        await reply(`Telegram не вернул звёзды: ${refund.error}`);
      } else if (await markRefunded(arg)) {
        await reply(`Возвращено звёзд: ${payment.stars}. Алмазов будет списано: ${payment.gems}.`);
      } else {
        await reply('Звёзды возвращены, но база не ответила. Отправьте ту же команду ещё раз.');
      }
    }
  }
  return json(200, { ok: true });
});
