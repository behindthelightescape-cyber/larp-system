-- 成就「送冒險點數」獎勵：後台成就編輯會存 reward_points，正式庫缺這個欄位導致儲存失敗
-- 可重複執行
alter table public.achievements add column if not exists reward_points integer not null default 0;

-- 讓 API 立刻認得新欄位（不然要等快取自己更新）
notify pgrst, 'reload schema';

select column_name, data_type, column_default from information_schema.columns
 where table_schema = 'public' and table_name = 'achievements' and column_name = 'reward_points';
