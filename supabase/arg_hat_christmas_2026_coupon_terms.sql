begin;

create or replace function public.issue_christmas_hat_coupon(p_member_id text) returns void
language plpgsql set search_path = ''
as $$
declare
  issued_at timestamptz := clock_timestamp();
begin
  insert into public.coupons (
    user_id, title, description, status, coupon_type, source_arg_hat_event, created_at, expiry_date
  )
  select p_member_id, '聖誕小禮物｜50 元折價券',
    '限台北館使用，需於結帳時出示，可折抵新台幣 50 元。不得兌換現金，每人限用一張，自發券日起 30 天內使用。',
    'available', 'discount', 'christmas-arg-2026', issued_at, issued_at + interval '720 hours'
  where exists (
    select 1 from public.arg_hat_claims
    where event_id = 'christmas-arg-2026' and member_id = p_member_id
  )
  on conflict (source_arg_hat_event, user_id) where source_arg_hat_event is not null do nothing;
end;
$$;

update public.coupons
set description = replace(description, '每張限用一次', '每人限用一張')
where source_arg_hat_event = 'christmas-arg-2026'
  and description like '%每張限用一次%';

commit;
