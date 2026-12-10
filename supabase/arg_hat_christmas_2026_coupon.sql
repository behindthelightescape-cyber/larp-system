begin;

alter table public.coupons add column source_arg_hat_event text;
create unique index coupons_arg_hat_member_uniq
  on public.coupons (source_arg_hat_event, user_id)
  where source_arg_hat_event is not null;

create function public.guard_arg_hat_coupon() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op <> 'INSERT' and old.source_arg_hat_event is not null then
      raise exception '活動折價券僅能由伺服器變更' using errcode = '42501';
    end if;
    if tg_op <> 'DELETE' and (new.source_arg_hat_event is not null
      or new.title = '聖誕小禮物｜50 元折價券') then
      raise exception '活動折價券僅能由伺服器發放' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create trigger guard_arg_hat_coupon
before insert or update or delete on public.coupons
for each row execute function public.guard_arg_hat_coupon();

create function public.issue_christmas_hat_coupon(p_member_id text) returns void
language plpgsql set search_path = ''
as $$
declare
  issued_at timestamptz := clock_timestamp();
begin
  insert into public.coupons (
    user_id, title, description, status, coupon_type, source_arg_hat_event, created_at, expiry_date
  )
  select p_member_id, '聖誕小禮物｜50 元折價券', '消費折抵新台幣 50 元。自發券日起 30 天內使用，每張限用一次。',
    'available', 'discount', 'christmas-arg-2026', issued_at, issued_at + interval '720 hours'
  where exists (
    select 1 from public.arg_hat_claims
    where event_id = 'christmas-arg-2026' and member_id = p_member_id
  )
  on conflict (source_arg_hat_event, user_id) where source_arg_hat_event is not null do nothing;
end;
$$;

revoke all on function public.issue_christmas_hat_coupon(text) from public, anon, authenticated;
grant execute on function public.issue_christmas_hat_coupon(text) to service_role;

create function public.grant_christmas_hat_coupon() returns trigger
language plpgsql set search_path = ''
as $$
begin
  perform public.issue_christmas_hat_coupon(new.member_id);
  return new;
end;
$$;

create trigger grant_christmas_hat_coupon
after insert on public.arg_hat_claims
for each row when (new.event_id = 'christmas-arg-2026')
execute function public.grant_christmas_hat_coupon();

create function public.arg_hat_reward_with_gift(
  p_event_id text, p_member_id text, p_completion_id text default null,
  p_option_code text default null, p_claim boolean default false
) returns jsonb
language plpgsql set search_path = ''
as $$
declare
  reward jsonb;
  gift jsonb;
begin
  reward := public.arg_hat_reward(p_event_id, p_member_id, p_completion_id, p_option_code, p_claim);
  if reward->>'status' = 'claimed' then
    select jsonb_build_object('title', title, 'expiry_date', expiry_date)
      into gift from public.coupons
      where source_arg_hat_event = p_event_id and user_id = p_member_id;
    if found then return reward || jsonb_build_object('gift', gift); end if;
  end if;
  return reward;
end;
$$;

revoke all on function public.arg_hat_reward_with_gift(text,text,text,text,boolean)
  from public, anon, authenticated;
grant execute on function public.arg_hat_reward_with_gift(text,text,text,text,boolean) to service_role;

commit;
