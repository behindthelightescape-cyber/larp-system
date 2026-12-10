-- 先套用 arg_hat_claim.sql。首次綁定停用發放，並在同一交易關閉造型室自助取得。
begin;

do $$
declare
  hat record;
begin
  for hat in
    select * from (values
      ('A', '170e1dbd-74c0-4a47-acdd-4366973a75a3'::uuid, 'X’mas 聖誕帽'),
      ('B', 'c57131d9-924f-4c84-b548-ef9cb8eb5b98'::uuid, 'X’mas 麋鹿帽'),
      ('C', '2e236dd9-6c77-4b33-9c2b-3d21a34b3a40'::uuid, 'X’mas 小精靈帽')
    ) as mapping(option_code, item_id, name)
  loop
    if not exists (
      select 1 from public.wardrobe_items
      where id = hat.item_id and name = hat.name and category = 'hat'
        and is_active and nullif(trim(img_url), '') is not null
    ) then
      raise exception '無法核對活動選項 % 的帽子或圖片', hat.option_code;
    end if;

    insert into public.arg_hat_options (event_id, option_code, item_id, enabled)
    values ('christmas-arg-2026', hat.option_code, hat.item_id, false)
    on conflict (event_id, option_code) do nothing;

    if not exists (
      select 1 from public.arg_hat_options
      where event_id = 'christmas-arg-2026'
        and option_code = hat.option_code and item_id = hat.item_id
    ) then
      raise exception '活動選項 % 已綁定其他品項', hat.option_code;
    end if;

    update public.wardrobe_items set is_discontinued = true
      where id = hat.item_id and is_discontinued is distinct from true;
  end loop;
end;
$$;

commit;
