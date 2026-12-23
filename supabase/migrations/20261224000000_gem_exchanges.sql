-- Обмен купленных алмазов на FDFI. Заявку создаёт Edge Function `gem-exchange`, выплату ведёт `gem-payouts`
-- (меню владельца в contracts/exchange). Алмазы за задания сервер не видит, поэтому они не обмениваются.
-- Инвариант: обменяно не больше, чем куплено за звёзды без возвратов.
create table if not exists public.gem_exchanges (
  id          bigint generated always as identity primary key,
  request_id  uuid not null unique,
  telegram_id bigint not null,
  gems        integer not null check (gems > 0),
  token_units bigint not null check (token_units > 0),
  wallet      text not null,
  network     text not null check (network in ('testnet', 'mainnet')),
  -- pending: ждёт владельца; sending: отдана в кошелёк, исход сверяется с сетью; paid / rejected: конец.
  status      text not null default 'pending' check (status in ('pending', 'sending', 'paid', 'rejected')),
  created_at  timestamptz not null default now(),
  sending_at  timestamptz,
  finished_at timestamptz,
  tx_hash     text,
  -- Кошелёк токенов, с которого отправляли: исход ищем только в его истории.
  sender      text,
  -- Номер попытки выплаты: запоздавший ответ по прошлой попытке не меняет новую.
  attempt     integer not null default 0,
  -- Отклонена из-за возврата звёзд: алмазы игроку не вернулись.
  refunded    boolean not null default false
);

create index if not exists gem_exchanges_telegram_id_idx on public.gem_exchanges (telegram_id);
-- Одна открытая заявка на игрока.
create unique index if not exists gem_exchanges_open_idx on public.gem_exchanges (telegram_id)
  where status in ('pending', 'sending');

alter table public.gem_exchanges enable row level security;

-- Все изменения баланса одного игрока идут по очереди.
create or replace function public.lock_player_gems(p_telegram_id bigint)
returns void
language sql
security definer
set search_path = public
as $$
  select pg_advisory_xact_lock(hashtextextended('gems:' || p_telegram_id, 0));
$$;

-- Куплено без возвратов минус обменяно; отрицательно, если вернули звёзды за уже обменянные алмазы.
create or replace function public.gem_balance(p_telegram_id bigint)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select sum(p.gems) from public.star_payments p
                    where p.telegram_id = p_telegram_id and p.refunded_at is null), 0)
       - coalesce((select sum(e.gems) from public.gem_exchanges e
                    where e.telegram_id = p_telegram_id and e.status <> 'rejected'), 0);
$$;

-- Игра добавляет к алмазам разницу с прошлым ответом (`syncPaidGems`), поэтому заявка списывает алмазы,
-- а отказ возвращает их ровно один раз на любом устройстве.
create or replace function public.paid_gems_total(p_telegram_id bigint)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select greatest(public.gem_balance(p_telegram_id), 0)::integer;
$$;

create or replace function public.gem_exchange_info(p_telegram_id bigint, p_hold_days integer)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'available', greatest(least(
      public.gem_balance(p_telegram_id),
      coalesce((select sum(p.gems) from public.star_payments p
                 where p.telegram_id = p_telegram_id and p.refunded_at is null
                   and p.paid_at <= now() - make_interval(days => p_hold_days)), 0)
      - coalesce((select sum(e.gems) from public.gem_exchanges e
                   where e.telegram_id = p_telegram_id and e.status <> 'rejected'), 0)
    ), 0),
    'next', (select jsonb_build_object('gems', p.gems, 'at', p.paid_at + make_interval(days => p_hold_days))
               from public.star_payments p
              where p.telegram_id = p_telegram_id and p.refunded_at is null
                and p.paid_at > now() - make_interval(days => p_hold_days)
              order by p.paid_at limit 1),
    'last', (select jsonb_build_object('id', e.id, 'gems', e.gems, 'tokenUnits', e.token_units::text, 'wallet', e.wallet,
                                       'status', e.status, 'finishedAt', e.finished_at, 'txHash', e.tx_hash, 'refunded', e.refunded)
               from public.gem_exchanges e where e.telegram_id = p_telegram_id order by e.id desc limit 1)
  );
$$;

-- 'ok' | 'open_exists' | 'not_enough'. Повтор того же p_request_id отвечает 'ok' и ничего не создаёт.
create or replace function public.create_gem_exchange(
  p_request_id uuid,
  p_telegram_id bigint,
  p_gems integer,
  p_token_units bigint,
  p_wallet text,
  p_network text,
  p_hold_days integer
) returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.lock_player_gems(p_telegram_id);
  if exists (select 1 from public.gem_exchanges where request_id = p_request_id and telegram_id = p_telegram_id) then
    return 'ok';
  end if;
  if exists (select 1 from public.gem_exchanges where telegram_id = p_telegram_id and status in ('pending', 'sending')) then
    return 'open_exists';
  end if;
  if p_gems > (public.gem_exchange_info(p_telegram_id, p_hold_days) ->> 'available')::bigint then
    return 'not_enough';
  end if;
  insert into public.gem_exchanges (request_id, telegram_id, gems, token_units, wallet, network)
  values (p_request_id, p_telegram_id, p_gems, p_token_units, p_wallet, p_network);
  return 'ok';
end;
$$;

-- Возврат звёзд отменяет ещё не отправленную заявку, если на неё больше не хватает купленных алмазов.
create or replace function public.mark_star_payment_refunded(p_charge_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  player bigint;
begin
  select telegram_id into player from public.star_payments where charge_id = p_charge_id;
  if not found then return false; end if;
  perform public.lock_player_gems(player);
  update public.star_payments set refunded_at = coalesce(refunded_at, now()) where charge_id = p_charge_id;
  if public.gem_balance(player) < 0 then
    update public.gem_exchanges set status = 'rejected', refunded = true, finished_at = now()
     where telegram_id = player and status = 'pending';
  end if;
  return true;
end;
$$;

-- exchanged: алмазы этой покупки обменяны или ждут выплаты, возвращать звёзды за них нельзя.
create or replace function public.get_star_payment(p_charge_id text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'telegram_id', p.telegram_id, 'gems', p.gems, 'stars', p.stars, 'refunded', p.refunded_at is not null,
    'exchanged', coalesce((select sum(e.gems) from public.gem_exchanges e
                            where e.telegram_id = p.telegram_id and e.status <> 'rejected'), 0)
               > coalesce((select sum(o.gems) from public.star_payments o
                            where o.telegram_id = p.telegram_id and o.refunded_at is null
                              and o.charge_id <> p.charge_id), 0)
  )
  from public.star_payments p where p.charge_id = p_charge_id;
$$;

create or replace function public.list_gem_exchanges(p_network text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id, 'telegramId', e.telegram_id, 'gems', e.gems, 'tokenUnits', e.token_units::text, 'wallet', e.wallet,
    'status', e.status, 'createdAt', e.created_at, 'sendingAt', e.sending_at, 'sender', e.sender, 'attempt', e.attempt) order by e.id), '[]'::jsonb)
  from public.gem_exchanges e where e.network = p_network and e.status in ('pending', 'sending');
$$;

-- Берёт заявки в работу перед подписью. Возвращает только те, что действительно взяты этим вызовом.
create or replace function public.claim_gem_exchanges(p_network text, p_ids bigint[], p_sender text)
returns jsonb
language sql
security definer
set search_path = public
as $$
  with claimed as (
    update public.gem_exchanges set status = 'sending', sending_at = now(), sender = p_sender, attempt = attempt + 1
     where id = any(p_ids) and network = p_network and status = 'pending'
    returning id
  )
  select coalesce(jsonb_agg(id order by id), '[]'::jsonb) from claimed;
$$;

-- Разрешены переходы: sending → paid, sending → pending (токены точно не ушли), pending → rejected.
-- Из sending — только с номером той попытки, которую проверяли.
create or replace function public.finish_gem_exchange(p_network text, p_id bigint, p_status text, p_tx_hash text, p_attempt integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  player bigint;
begin
  select telegram_id into player from public.gem_exchanges where id = p_id and network = p_network;
  if not found then return false; end if;
  perform public.lock_player_gems(player);
  -- Пока заявка была в работе, звёзды могли вернуть: тогда повторно её не выплачиваем.
  if p_status = 'pending' and public.gem_balance(player) < 0 then
    update public.gem_exchanges set status = 'rejected', refunded = true, finished_at = now()
     where id = p_id and status = 'sending' and attempt = p_attempt;
    return found;
  end if;
  update public.gem_exchanges set
    status = p_status,
    sending_at = case when p_status = 'pending' then null else sending_at end,
    finished_at = case when p_status = 'pending' then null else now() end,
    tx_hash = case when p_status = 'paid' then p_tx_hash end
  where id = p_id and network = p_network
    and ((status = 'sending' and attempt = p_attempt and p_status in ('paid', 'pending')) or (status = 'pending' and p_status = 'rejected'));
  return found;
end;
$$;

revoke all on function public.lock_player_gems(bigint) from public, anon, authenticated;
revoke all on function public.gem_balance(bigint) from public, anon, authenticated;
grant execute on function public.gem_balance(bigint) to service_role;
revoke all on function public.gem_exchange_info(bigint, integer) from public, anon, authenticated;
revoke all on function public.create_gem_exchange(uuid, bigint, integer, bigint, text, text, integer) from public, anon, authenticated;
revoke all on function public.list_gem_exchanges(text) from public, anon, authenticated;
revoke all on function public.claim_gem_exchanges(text, bigint[], text) from public, anon, authenticated;
revoke all on function public.finish_gem_exchange(text, bigint, text, text, integer) from public, anon, authenticated;
grant execute on function public.gem_exchange_info(bigint, integer) to service_role;
grant execute on function public.create_gem_exchange(uuid, bigint, integer, bigint, text, text, integer) to service_role;
grant execute on function public.list_gem_exchanges(text) to service_role;
grant execute on function public.claim_gem_exchanges(text, bigint[], text) to service_role;
grant execute on function public.finish_gem_exchange(text, bigint, text, text, integer) to service_role;
