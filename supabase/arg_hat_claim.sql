begin;

create table public.arg_hat_options (
  event_id text not null,
  option_code text not null check (option_code in ('A', 'B', 'C')),
  item_id uuid not null unique references public.wardrobe_items(id),
  enabled boolean not null default false,
  primary key (event_id, option_code)
);

create table public.arg_hat_claims (
  event_id text not null,
  member_id text not null references public.users(id),
  completion_id text not null,
  option_code text not null,
  item_id uuid not null references public.wardrobe_items(id),
  claimed_at timestamptz not null default now(),
  primary key (event_id, member_id),
  unique (event_id, completion_id),
  foreign key (event_id, option_code) references public.arg_hat_options(event_id, option_code)
);

alter table public.arg_hat_options enable row level security;
alter table public.arg_hat_claims enable row level security;
revoke all on public.arg_hat_options, public.arg_hat_claims from public, anon, authenticated;
grant select, insert, update, delete on public.arg_hat_options to service_role;
grant select, insert on public.arg_hat_claims to service_role;

-- 由擁有者查白名單，避免一般會員因 RLS 看不到品項而略過保護。
create function public.is_arg_hat(p_item_id uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.arg_hat_options where item_id = p_item_id);
$$;
revoke all on function public.is_arg_hat(uuid) from public;
grant execute on function public.is_arg_hat(uuid) to anon, authenticated;

create function public.guard_arg_hat_ownership() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op <> 'INSERT' and public.is_arg_hat(old.item_id) then
      raise exception '活動帽僅能由領獎服務發放' using errcode = '42501';
    end if;
    if tg_op <> 'DELETE' and public.is_arg_hat(new.item_id) then
      raise exception '活動帽僅能由領獎服務發放' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create trigger guard_arg_hat_ownership
before insert or update or delete on public.user_wardrobe
for each row execute function public.guard_arg_hat_ownership();

create function public.guard_arg_hat_equipped() returns trigger
language plpgsql set search_path = ''
as $$
declare
  candidate text;
  hat_id uuid;
begin
  if current_user not in ('anon', 'authenticated') then return new; end if;
  if jsonb_typeof(new.equipped::jsonb) is distinct from 'object' then return new; end if;
  for candidate in select value from jsonb_each_text(new.equipped::jsonb)
  loop
    if pg_input_is_valid(candidate, 'uuid') then
      hat_id := candidate::uuid;
      if public.is_arg_hat(hat_id) and not exists (
        select 1 from public.user_wardrobe where user_id = new.user_id and item_id = hat_id
      ) then
        raise exception '請先領取活動帽' using errcode = '42501';
      end if;
    end if;
  end loop;
  return new;
end;
$$;

create trigger guard_arg_hat_equipped
before insert or update on public.user_wardrobe_equipped
for each row execute function public.guard_arg_hat_equipped();

create function public.arg_hat_reward(
  p_event_id text,
  p_member_id text,
  p_completion_id text default null,
  p_option_code text default null,
  p_claim boolean default false
) returns jsonb
language plpgsql set search_path = ''
as $$
declare
  reward public.arg_hat_claims%rowtype;
  hat_id uuid;
  hat_name text;
begin
  if p_claim then
    -- 串行處理同一會員，確保等待中的請求看得到已提交的第一頂帽子。
    perform pg_advisory_xact_lock(hashtext(p_event_id), hashtext(p_member_id));
  end if;
  select * into reward from public.arg_hat_claims
    where event_id = p_event_id and member_id = p_member_id;
  if found then
    select name into hat_name from public.wardrobe_items where id = reward.item_id;
    return jsonb_build_object('status', 'claimed', 'option', reward.option_code,
      'item_id', reward.item_id, 'name', hat_name);
  end if;
  if p_completion_id is null then return jsonb_build_object('status', 'unclaimed'); end if;

  if exists (select 1 from public.arg_hat_claims
      where event_id = p_event_id and completion_id = p_completion_id) then
    return jsonb_build_object('status', 'completion_used');
  end if;
  select item.id, item.name into hat_id, hat_name
    from public.arg_hat_options opt
    join public.wardrobe_items item on item.id = opt.item_id
    where opt.event_id = p_event_id and opt.option_code = p_option_code
      and opt.enabled and item.category = 'hat' and item.is_active and item.is_discontinued
      and nullif(trim(item.img_url), '') is not null
    for share of opt, item;
  if not found then return jsonb_build_object('status', 'unavailable'); end if;
  if not p_claim then
    return jsonb_build_object('status', 'ready', 'option', p_option_code, 'name', hat_name);
  end if;

  insert into public.arg_hat_claims (event_id, member_id, completion_id, option_code, item_id)
    values (p_event_id, p_member_id, p_completion_id, p_option_code, hat_id)
    on conflict (event_id, completion_id) do nothing;
  if not found then return jsonb_build_object('status', 'completion_used'); end if;

  insert into public.user_wardrobe (user_id, item_id)
    select p_member_id, hat_id where not exists (
      select 1 from public.user_wardrobe where user_id = p_member_id and item_id = hat_id
    );
  return jsonb_build_object('status', 'claimed', 'option', p_option_code,
    'item_id', hat_id, 'name', hat_name);
end;
$$;

revoke all on function public.arg_hat_reward(text, text, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.arg_hat_reward(text, text, text, text, boolean) to service_role;

commit;
