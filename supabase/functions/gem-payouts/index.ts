// Supabase Edge Function: заявки «алмазы → FDFI», сторона владельца (меню contracts/exchange).
// Заголовок x-payout-key должен совпасть с секретом GEM_PAYOUT_KEY. Ключ меняет только статусы заявок:
// токены уходят из кошелька владельца после его подписи.
// { action: 'list', network } → { orders }
// { action: 'claim', network, ids, sender } → { ids } — взяты в работу, sender — кошелёк токенов владельца
// { action: 'finish', network, id, status: 'paid' | 'pending' | 'rejected', attempt, txHash? } → { ok }

import { callRpc, json } from '../_shared/telegram.ts';

const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

async function sameKey(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const key = Deno.env.get('GEM_PAYOUT_KEY');
  if (!key || key.length < 32) return json(500, { error: 'not_configured' });
  if (!(await sameKey(req.headers.get('x-payout-key') ?? '', key))) return json(401, { error: 'unauthorized' });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'bad_json' });
  }
  const { action, network } = body ?? {};
  if (network !== 'testnet' && network !== 'mainnet') return json(400, { error: 'bad_network' });

  const run = async (name: string, args: Record<string, unknown>, field: string) => {
    const res = await callRpc(name, args);
    if (!res.ok) {
      console.error(`${name} failed`, res.status, await res.text());
      return json(502, { error: 'db_error' });
    }
    return json(200, { [field]: await res.json() });
  };

  if (action === 'list') return run('list_gem_exchanges', { p_network: network }, 'orders');
  if (action === 'claim') {
    const { ids, sender } = body;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || !ids.every(isId)) return json(400, { error: 'bad_ids' });
    if (typeof sender !== 'string' || !/^0:[0-9a-f]{64}$/.test(sender)) return json(400, { error: 'bad_sender' });
    return run('claim_gem_exchanges', { p_network: network, p_ids: ids, p_sender: sender }, 'ids');
  }
  if (action === 'finish') {
    const { id, status, txHash, attempt } = body;
    if (!isId(id) || !['paid', 'pending', 'rejected'].includes(String(status))) return json(400, { error: 'bad_order' });
    if (!Number.isInteger(attempt)) return json(400, { error: 'bad_attempt' });
    if (status === 'paid' && !/^[0-9a-f]{64}$/.test(String(txHash))) return json(400, { error: 'bad_tx' });
    return run(
      'finish_gem_exchange',
      { p_network: network, p_id: id, p_status: status, p_tx_hash: txHash ?? null, p_attempt: attempt },
      'ok',
    );
  }
  return json(400, { error: 'bad_action' });
});
