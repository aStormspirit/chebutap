-- Покупка алмазов за Telegram Stars. Пишет только Edge Function `bot-webhook` (service role).
-- Одна строка — один платёж Telegram; повторная доставка того же платежа ничего не меняет.
create table if not exists public.star_payments (
  charge_id   text primary key,
  telegram_id bigint not null,
  pack_id     text not null,
  gems        integer not null check (gems > 0),
  stars       integer not null check (stars > 0),
  paid_at     timestamptz not null default now(),
  refunded_at timestamptz
);

create index if not exists star_payments_telegram_id_idx on public.star_payments (telegram_id);

-- RLS без политик: anon/authenticated не читают и не пишут, service role обходит RLS.
alter table public.star_payments enable row level security;

comment on column public.star_payments.charge_id is 'telegram_payment_charge_id: нужен для возврата звёзд';

create or replace function public.record_star_payment(
  p_charge_id text,
  p_telegram_id bigint,
  p_pack_id text,
  p_gems integer,
  p_stars integer
) returns void
language sql
security definer
set search_path = public
as $$
  insert into public.star_payments (charge_id, telegram_id, pack_id, gems, stars)
  values (p_charge_id, p_telegram_id, p_pack_id, p_gems, p_stars)
  on conflict (charge_id) do nothing;
$$;

-- Помечает платёж возвращённым. false — такого платежа нет.
create or replace function public.mark_star_payment_refunded(p_charge_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.star_payments set refunded_at = coalesce(refunded_at, now()) where charge_id = p_charge_id;
  return found;
end;
$$;

-- Кому и вернулся ли уже платёж; null — такого платежа нет.
create or replace function public.get_star_payment(p_charge_id text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('telegram_id', p.telegram_id, 'gems', p.gems, 'stars', p.stars, 'refunded', p.refunded_at is not null)
  from public.star_payments p where p.charge_id = p_charge_id;
$$;

-- Сколько алмазов игрок купил за всё время, без возвращённых покупок.
create or replace function public.paid_gems_total(p_telegram_id bigint)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(p.gems), 0)::integer
  from public.star_payments p
  where p.telegram_id = p_telegram_id and p.refunded_at is null;
$$;

revoke all on function public.record_star_payment(text, bigint, text, integer, integer) from public, anon, authenticated;
revoke all on function public.mark_star_payment_refunded(text) from public, anon, authenticated;
revoke all on function public.get_star_payment(text) from public, anon, authenticated;
revoke all on function public.paid_gems_total(bigint) from public, anon, authenticated;
grant execute on function public.record_star_payment(text, bigint, text, integer, integer) to service_role;
grant execute on function public.mark_star_payment_refunded(text) to service_role;
grant execute on function public.get_star_payment(text) to service_role;
grant execute on function public.paid_gems_total(bigint) to service_role;
