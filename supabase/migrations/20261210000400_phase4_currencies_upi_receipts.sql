-- Phase 4: group currencies, profiles with UPI IDs, receipts, and repayment notifications.
--   * Each group has one currency, chosen when it is created. Admins can change it only while the
--     group has no expenses or repayments. There is no conversion between currencies.
--   * Each person can save a UPI ID and an email-notification preference. Group members can see
--     each other's UPI IDs so they can pay one another.
--   * An expense can have one receipt (image or PDF, up to 5 MB) in a private Storage bucket.
--     Group members can view it; the expense's creator or an admin can add, replace, or remove it.
--   * The person who records a pending repayment can claim one notification for it; the app's
--     server then emails the recipient, if they want email.
-- Apply after 20261210000300_phase3_invitation_limits.sql. Safe to run again.
begin;

-- Currencies ----------------------------------------------------------------------------------
do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'wallet_private.groups'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%currency%' loop
    execute format('alter table wallet_private.groups drop constraint %I', c.conname);
  end loop;
end $$;
alter table wallet_private.groups add constraint wallet_groups_currency
  check (currency in ('INR','USD','EUR','GBP','AED','SGD','AUD','CAD'));

create or replace function wallet_private.wallet_create_group(group_name text, currency_code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer(); gid uuid;
begin
  if group_name is null or length(trim(group_name)) not between 1 and 80 then raise exception 'Enter a group name of 1–80 characters.'; end if;
  if currency_code is null or upper(currency_code) not in ('INR','USD','EUR','GBP','AED','SGD','AUD','CAD') then raise exception 'Choose a supported currency.'; end if;
  if (select count(*) from wallet_private.groups g where g.created_by = actor and g.created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You have created 10 groups today. Please try again tomorrow.';
  end if;
  insert into wallet_private.groups(name,created_by,currency) values (trim(group_name), actor, upper(currency_code)) returning id into gid;
  insert into wallet_private.members(group_id,user_id,role,joined_at) values (gid, actor, 'admin', now());
  perform wallet_private.log_activity(gid, actor, 'member_joined', null, '{}'::jsonb);
  return gid;
end $$;

create or replace function wallet_private.wallet_set_group_currency(gid uuid, currency_code text) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid, true); old_currency text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if currency_code is null or upper(currency_code) not in ('INR','USD','EUR','GBP','AED','SGD','AUD','CAD') then raise exception 'Choose a supported currency.'; end if;
  select currency into old_currency from wallet_private.groups where id = gid;
  if old_currency = upper(currency_code) then return; end if;
  if exists(select 1 from wallet_private.expenses where group_id = gid) or exists(select 1 from wallet_private.settlements where group_id = gid) then
    raise exception 'The currency can only be changed before any expenses or repayments are recorded.';
  end if;
  update wallet_private.groups set currency = upper(currency_code) where id = gid;
  perform wallet_private.log_activity(gid, actor, 'currency_changed', null, jsonb_build_object('from', old_currency, 'to', upper(currency_code)));
end $$;

-- Profiles ------------------------------------------------------------------------------------
create table if not exists wallet_private.profiles (
  user_id uuid primary key references auth.users(id),
  upi_id text check (upi_id is null or upi_id ~ '^[A-Za-z0-9._-]{2,255}@[A-Za-z][A-Za-z0-9]{1,63}$'),
  notify_email boolean not null default true,
  updated_at timestamptz not null default now()
);
alter table wallet_private.profiles enable row level security;
revoke all on wallet_private.profiles from public, anon, authenticated;
drop policy if exists "No direct role access" on wallet_private.profiles;
create policy "No direct role access" on wallet_private.profiles for all to anon, authenticated using (false) with check (false);

create or replace function wallet_private.wallet_profile() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer();
begin
  return coalesce((select jsonb_build_object('upi_id', p.upi_id, 'notify_email', p.notify_email) from wallet_private.profiles p where p.user_id = actor),
                  jsonb_build_object('upi_id', null, 'notify_email', true));
end $$;

create or replace function wallet_private.wallet_update_profile(upi text, notify boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer(); clean text := nullif(trim(coalesce(upi, '')), '');
begin
  if clean is not null and clean !~ '^[A-Za-z0-9._-]{2,255}@[A-Za-z][A-Za-z0-9]{1,63}$' then
    raise exception 'Enter a UPI ID like name@bank, or leave it empty.';
  end if;
  insert into wallet_private.profiles as p (user_id, upi_id, notify_email, updated_at) values (actor, clean, coalesce(notify, true), now())
  on conflict (user_id) do update set upi_id = excluded.upi_id, notify_email = excluded.notify_email, updated_at = now();
end $$;

-- Receipts ------------------------------------------------------------------------------------
alter table wallet_private.expenses
  add column if not exists receipt_path text,
  add column if not exists receipt_type text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 5242880, array['image/jpeg','image/png','image/webp','image/heic','application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Receipt objects are stored as <group id>/<expense id>/<file name>.
create or replace function wallet_private.receipt_allowed(object_name text, for_write boolean)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); g text := split_part(object_name, '/', 1); e text := split_part(object_name, '/', 2);
  uuid_pattern text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if actor is null or g !~* uuid_pattern or e !~* uuid_pattern or split_part(object_name, '/', 3) = '' or split_part(object_name, '/', 4) <> '' then return false; end if;
  if not exists(select 1 from auth.users where id = actor and email_confirmed_at is not null) then return false; end if;
  if not wallet_private.is_active(g::uuid, actor) then return false; end if;
  if not for_write then
    return exists(select 1 from wallet_private.expenses x where x.id = e::uuid and x.group_id = g::uuid);
  end if;
  return exists(select 1 from wallet_private.expenses x where x.id = e::uuid and x.group_id = g::uuid and x.deleted_at is null
                and (x.created_by = actor or wallet_private.is_admin(g::uuid, actor)));
end $$;

drop policy if exists "Wallet receipts: members read" on storage.objects;
drop policy if exists "Wallet receipts: creator or admin uploads" on storage.objects;
drop policy if exists "Wallet receipts: creator or admin deletes" on storage.objects;
create policy "Wallet receipts: members read" on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and wallet_private.receipt_allowed(name, false));
create policy "Wallet receipts: creator or admin uploads" on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and wallet_private.receipt_allowed(name, true));
create policy "Wallet receipts: creator or admin deletes" on storage.objects for delete to authenticated
  using (bucket_id = 'receipts' and wallet_private.receipt_allowed(name, true));

create or replace function wallet_private.wallet_set_receipt(gid uuid, eid uuid, object_path text, content_type text) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select * into e from wallet_private.expenses x where x.id = eid and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can change its receipt.';
  end if;
  if object_path is null then
    if e.receipt_path is null then return; end if;
    update wallet_private.expenses x set receipt_path = null, receipt_type = null where x.id = eid;
    perform wallet_private.log_activity(gid, actor, 'receipt_removed', eid, jsonb_build_object('description', e.description));
    return;
  end if;
  if object_path not like gid::text || '/' || eid::text || '/%' or split_part(object_path, '/', 4) <> ''
     or content_type not in ('image/jpeg','image/png','image/webp','image/heic','application/pdf') then
    raise exception 'That receipt file does not belong to this expense.';
  end if;
  if not exists(select 1 from storage.objects o where o.bucket_id = 'receipts' and o.name = object_path) then
    raise exception 'The receipt upload did not finish. Please try again.';
  end if;
  if e.receipt_path = object_path then return; end if;
  update wallet_private.expenses x set receipt_path = object_path, receipt_type = content_type where x.id = eid;
  perform wallet_private.log_activity(gid, actor, case when e.receipt_path is null then 'receipt_added' else 'receipt_replaced' end, eid,
    jsonb_build_object('description', e.description));
end $$;

-- Repayment notifications ---------------------------------------------------------------------
alter table wallet_private.settlements add column if not exists notified_at timestamptz;

-- Returns what the server needs to email the recipient, once per pending repayment, and only to
-- the person who recorded it. Returns null when there is nothing to send.
create or replace function wallet_private.wallet_claim_notification(gid uuid, sid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); s wallet_private.settlements%rowtype;
begin
  select * into s from wallet_private.settlements x where x.id = sid and x.group_id = gid for update;
  if not found or s.created_by <> actor or s.sender <> actor or s.status <> 'pending' or s.notified_at is not null then return null; end if;
  update wallet_private.settlements x set notified_at = now() where x.id = sid;
  return jsonb_build_object(
    'recipient', s.recipient,
    'wants_email', coalesce((select p.notify_email from wallet_private.profiles p where p.user_id = s.recipient), true),
    'sender_name', coalesce((select nullif(u.raw_user_meta_data->>'display_name', '') from auth.users u where u.id = s.sender), 'A group member'),
    'group_name', (select g.name from wallet_private.groups g where g.id = gid),
    'currency', (select g.currency from wallet_private.groups g where g.id = gid),
    'amount', s.amount);
end $$;

-- Reads ---------------------------------------------------------------------------------------
create or replace function wallet_private.wallet_group(gid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid);
begin
  return jsonb_build_object(
    'group', (select to_jsonb(g) from wallet_private.groups g where id = gid),
    'members', coalesce((select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'role', m.role, 'joined_at', m.joined_at, 'left_at', m.left_at,
        'name', coalesce(nullif(u.raw_user_meta_data->>'display_name', ''), 'Member'),
        'upi_id', case when m.left_at is null then p.upi_id end) order by m.joined_at, m.user_id)
      from wallet_private.members m join auth.users u on u.id = m.user_id
      left join wallet_private.profiles p on p.user_id = m.user_id where m.group_id = gid), '[]'::jsonb),
    'expenses', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'description', e.description, 'amount', e.amount,
        'paid_by', e.paid_by, 'spent_on', e.spent_on, 'created_by', e.created_by, 'created_at', e.created_at,
        'share_mode', e.share_mode, 'version', e.version, 'updated_at', e.updated_at,
        'receipt_path', e.receipt_path, 'receipt_type', e.receipt_type) order by e.spent_on desc, e.created_at desc)
      from wallet_private.expenses e where e.group_id = gid and e.deleted_at is null), '[]'::jsonb),
    'shares', coalesce((select jsonb_agg(jsonb_build_object('expense_id', s.expense_id, 'user_id', s.user_id, 'amount', s.amount))
      from wallet_private.shares s join wallet_private.expenses e on e.id = s.expense_id
      where e.group_id = gid and e.deleted_at is null), '[]'::jsonb),
    'settlements', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'sender', s.sender, 'recipient', s.recipient,
        'amount', s.amount, 'status', s.status, 'created_by', s.created_by, 'created_at', s.created_at, 'responded_at', s.responded_at)
        order by s.created_at desc)
      from wallet_private.settlements s where s.group_id = gid), '[]'::jsonb),
    'activity', coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at desc, a.id desc) from (
        select x.id, x.actor, x.kind, x.subject_id, x.details, x.created_at from wallet_private.activity x
        where x.group_id = gid order by x.created_at desc, x.id desc limit 50) a), '[]'::jsonb),
    'invitations', case when wallet_private.is_admin(gid, actor) then
      coalesce((select jsonb_agg(jsonb_build_object('email', email, 'expires_at', expires_at)) from wallet_private.invitations
        where group_id = gid and accepted_at is null and expires_at > now()), '[]'::jsonb) else '[]'::jsonb end
  );
end $$;

create or replace function wallet_private.wallet_setup_version() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  perform wallet_private.viewer();
  return 6;
end $$;

-- Public entry points -------------------------------------------------------------------------
create or replace function public.wallet_create_group(group_name text, currency_code text) returns uuid
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_create_group(group_name, currency_code) $$;
create or replace function public.wallet_set_group_currency(gid uuid, currency_code text) returns void
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_set_group_currency(gid, currency_code) $$;
create or replace function public.wallet_profile() returns jsonb
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_profile() $$;
create or replace function public.wallet_update_profile(upi text, notify boolean) returns void
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_update_profile(upi, notify) $$;
create or replace function public.wallet_set_receipt(gid uuid, eid uuid, object_path text, content_type text) returns void
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_set_receipt(gid, eid, object_path, content_type) $$;
create or replace function public.wallet_claim_notification(gid uuid, sid uuid) returns jsonb
language sql security invoker set search_path = '' as $$ select wallet_private.wallet_claim_notification(gid, sid) $$;

-- Grants --------------------------------------------------------------------------------------
-- receipt_allowed is called by Storage policies, which run as the signed-in user.
revoke all on function wallet_private.receipt_allowed(text,boolean) from public, anon;
grant execute on function wallet_private.receipt_allowed(text,boolean) to authenticated;
revoke all on function wallet_private.wallet_create_group(text,text), wallet_private.wallet_set_group_currency(uuid,text),
  wallet_private.wallet_profile(), wallet_private.wallet_update_profile(text,boolean),
  wallet_private.wallet_set_receipt(uuid,uuid,text,text), wallet_private.wallet_claim_notification(uuid,uuid),
  public.wallet_create_group(text,text), public.wallet_set_group_currency(uuid,text), public.wallet_profile(),
  public.wallet_update_profile(text,boolean), public.wallet_set_receipt(uuid,uuid,text,text), public.wallet_claim_notification(uuid,uuid)
  from public, anon;
grant execute on function wallet_private.wallet_create_group(text,text), wallet_private.wallet_set_group_currency(uuid,text),
  wallet_private.wallet_profile(), wallet_private.wallet_update_profile(text,boolean),
  wallet_private.wallet_set_receipt(uuid,uuid,text,text), wallet_private.wallet_claim_notification(uuid,uuid),
  public.wallet_create_group(text,text), public.wallet_set_group_currency(uuid,text), public.wallet_profile(),
  public.wallet_update_profile(text,boolean), public.wallet_set_receipt(uuid,uuid,text,text), public.wallet_claim_notification(uuid,uuid)
  to authenticated;

notify pgrst, 'reload schema';
commit;
