// Supabase Edge Function: обмен купленных алмазов на FDFI, сторона игрока.
// { initData, action: 'info' } → { enabled, network, unitsPerGem, minGems, holdDays, available, next, last }
// { initData, action: 'create', requestId, gems, wallet, network } → { result: 'ok' | 'open_exists' | 'not_enough' }
// Токены отправляет владелец из своего меню (gem-payouts), ключа кошелька на сервере нет.
// Секреты: TELEGRAM_BOT_TOKEN, GEM_EXCHANGE_NETWORK, GEM_EXCHANGE_TESTERS (см. _shared/gemExchange.ts).

import { callRpc, CORS, json, verifyInitData } from '../_shared/telegram.ts';
import { exchangeRules, MIN_GEMS, UNITS_PER_GEM } from '../_shared/gemExchange.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (body.action !== 'info' && body.action !== 'create') return json(400, { error: 'bad_action' });

  const rules = exchangeRules(user.id);
  if (!rules) return body.action === 'info' ? json(200, { enabled: false }) : json(403, { error: 'closed' });

  if (body.action === 'info') {
    const res = await callRpc('gem_exchange_info', { p_telegram_id: user.id, p_hold_days: rules.holdDays });
    if (!res.ok) {
      console.error('gem_exchange_info failed', res.status, await res.text());
      return json(502, { error: 'db_error' });
    }
    return json(200, { enabled: true, ...rules, unitsPerGem: UNITS_PER_GEM, minGems: MIN_GEMS, ...(await res.json()) });
  }

  const { requestId, gems, wallet, network } = body;
  if (typeof requestId !== 'string' || !UUID.test(requestId)) return json(400, { error: 'bad_request_id' });
  if (typeof gems !== 'number' || !Number.isInteger(gems) || gems < MIN_GEMS || gems > 1_000_000) {
    return json(400, { error: 'bad_gems' });
  }
  if (typeof wallet !== 'string' || !/^0:[0-9a-f]{64}$/.test(wallet)) return json(400, { error: 'bad_wallet' });
  if (network !== rules.network) return json(400, { error: 'bad_network' });

  const res = await callRpc('create_gem_exchange', {
    p_request_id: requestId,
    p_telegram_id: user.id,
    p_gems: gems,
    p_token_units: gems * UNITS_PER_GEM,
    p_wallet: wallet,
    p_network: rules.network,
    p_hold_days: rules.holdDays,
  });
  if (!res.ok) {
    console.error('create_gem_exchange failed', res.status, await res.text());
    return json(502, { error: 'db_error' });
  }
  return json(200, { result: await res.json() });
});
