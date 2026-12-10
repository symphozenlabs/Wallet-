-- Phase 1: trustworthy money.
--   * Expenses are shared by the members present when they were added. Joining no longer
--     re-splits history; an expense's creator or an admin can include everyone explicitly.
--   * A repayment recorded by the person who paid waits for the recipient to confirm it.
--     Only confirmed repayments affect balances.
--   * Expenses can be edited or deleted by their creator or a group admin, with version
--     checks, and deleted expenses are kept (soft delete).
--   * Every change is written to an activity history.
-- Apply after 001, 002 and 20261004000100 in the Supabase SQL Editor. Safe to run again.
begin;

-- Columns ---------------------------------------------------------------------------------
alter table wallet_private.expenses
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz,
  add column if not exists updated_by uuid references auth.users(id),
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references auth.users(id);
alter table wallet_private.settlements
  add column if not exists status text not null default 'confirmed'
    check (status in ('pending','confirmed','declined','cancelled')),
  add column if not exists responded_at timestamptz,
  add column if not exists responded_by uuid references auth.users(id);

-- Activity history ------------------------------------------------------------------------
create table if not exists wallet_private.activity (
  id bigint generated always as identity primary key,
  group_id uuid not null references wallet_private.groups(id),
  actor uuid not null references auth.users(id),
  kind text not null,
  subject_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists wallet_activity_group on wallet_private.activity(group_id, created_at desc);
alter table wallet_private.activity enable row level security;
revoke all on wallet_private.activity from public, anon, authenticated;
drop policy if exists "No direct role access" on wallet_private.activity;
create policy "No direct role access" on wallet_private.activity
  for all to anon, authenticated using (false) with check (false);

-- Backfill history once from existing records.
insert into wallet_private.activity(group_id,actor,kind,subject_id,details,created_at)
select * from (
  select m.group_id, m.user_id, 'member_joined', null::uuid, '{}'::jsonb, m.joined_at from wallet_private.members m
  union all
  select e.group_id, e.created_by, 'expense_added', e.id,
    jsonb_build_object('description',e.description,'amount',e.amount,'paid_by',e.paid_by), e.created_at
  from wallet_private.expenses e
  union all
  select s.group_id, s.created_by, 'repayment_recorded', s.id,
    jsonb_build_object('sender',s.sender,'recipient',s.recipient,'amount',s.amount,'status',s.status), s.created_at
  from wallet_private.settlements s
) existing
where not exists (select 1 from wallet_private.activity);

-- Private helpers (not callable by app roles) -----------------------------------------------
create or replace function wallet_private.log_activity(gid uuid, actor uuid, kind text, subject uuid, details jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into wallet_private.activity(group_id,actor,kind,subject_id,details)
  values (gid, actor, kind, subject, coalesce(details,'{}'::jsonb));
$$;

-- Splits one expense equally between the given group members, in joining order.
create or replace function wallet_private.split_expense(eid uuid, participants uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare gid uuid; total bigint; n bigint;
begin
  select e.group_id, e.amount into gid, total from wallet_private.expenses e where e.id = eid;
  select count(*) into n from wallet_private.members m where m.group_id = gid and m.user_id = any(participants);
  if n = 0 then raise exception 'An expense needs at least one participant.'; end if;
  delete from wallet_private.shares s where s.expense_id = eid;
  insert into wallet_private.shares(expense_id,user_id,amount)
  select eid, p.user_id, total / n + case when p.position <= total % n then 1 else 0 end
  from (select m.user_id, row_number() over (order by m.joined_at, m.user_id) as position
        from wallet_private.members m where m.group_id = gid and m.user_id = any(participants)) p;
end $$;

create or replace function wallet_private.is_admin(gid uuid, actor uuid)
returns boolean language sql security definer set search_path = '' as $$
  select exists(select 1 from wallet_private.members where group_id = gid and user_id = actor and role = 'admin');
$$;

-- Joining no longer changes earlier expenses ------------------------------------------------
create or replace function wallet_private.wallet_accept_invite(invitation_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer(); address text; invitation wallet_private.invitations%rowtype; joined boolean;
begin
  select lower(email) into address from auth.users where id = actor;
  select * into invitation from wallet_private.invitations where id = invitation_id;
  if not found or invitation.email <> address then raise exception 'This invitation is unavailable or belongs to another email address.'; end if;
  perform 1 from wallet_private.groups where id = invitation.group_id for update;
  select * into invitation from wallet_private.invitations where id = invitation_id for update;
  if invitation.email <> address or invitation.expires_at <= now() or invitation.accepted_at is not null then
    raise exception 'This invitation is unavailable or belongs to another email address.';
  end if;
  insert into wallet_private.members values (invitation.group_id, actor, 'member', now()) on conflict do nothing;
  joined := found;
  update wallet_private.invitations set accepted_at = now() where id = invitation_id;
  if joined then perform wallet_private.log_activity(invitation.group_id, actor, 'member_joined', null, '{}'::jsonb); end if;
  return invitation.group_id;
end $$;

-- Adding an expense: split between current members, recorded in history ------------------
create or replace function wallet_private.wallet_add_shared_expense(gid uuid, expense_id uuid, title text, total bigint, payer uuid, expense_date date, splits jsonb, mode text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); result uuid; current_splits jsonb; member_count bigint;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if mode is distinct from 'everyone' then raise exception 'Expenses are shared equally with everyone in this group.'; end if;
  if exists(select 1 from wallet_private.expenses where id = expense_id) then
    if not exists(select 1 from wallet_private.expenses where id = expense_id and group_id = gid and created_by = actor
                  and description = trim(title) and amount = total and paid_by = payer and spent_on = expense_date and share_mode = mode) then
      raise exception 'This expense request was already saved with different details. Refresh the group.';
    end if;
    return expense_id;
  end if;
  select count(*) into member_count from wallet_private.members where group_id = gid;
  select jsonb_agg(jsonb_build_object('user_id', user_id, 'amount', total / member_count + case when position <= total % member_count then 1 else 0 end))
    into current_splits
    from (select user_id, row_number() over (order by joined_at, user_id) as position from wallet_private.members where group_id = gid) members;
  result := public.wallet_add_expense(gid, expense_id, title, total, payer, expense_date, current_splits);
  update wallet_private.expenses set share_mode = mode where id = result;
  perform wallet_private.log_activity(gid, actor, 'expense_added', result,
    jsonb_build_object('description', trim(title), 'amount', total, 'paid_by', payer));
  return result;
end $$;

-- Editing an expense --------------------------------------------------------------------------
create or replace function wallet_private.wallet_update_expense(gid uuid, eid uuid, expected_version integer, title text, total bigint, payer uuid, expense_date date) returns integer
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype; participants uuid[];
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select * into e from wallet_private.expenses x where x.id = eid and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can change it.';
  end if;
  if title is null or length(trim(title)) not between 1 and 160 or total is null or total not between 1 and 1000000000000 or expense_date is null then
    raise exception 'Check the expense description, amount, and date.';
  end if;
  if not exists(select 1 from wallet_private.members where group_id = gid and user_id = payer) then raise exception 'The payer must belong to this group.'; end if;
  -- The same edit sent twice (a retry) succeeds without changing anything again.
  if e.version = expected_version + 1 and e.updated_by = actor and e.description = trim(title) and e.amount = total and e.paid_by = payer and e.spent_on = expense_date then
    return e.version;
  end if;
  if expected_version is distinct from e.version then raise exception 'Someone changed this expense in the meantime. Refresh the group and try again.'; end if;
  if e.description = trim(title) and e.amount = total and e.paid_by = payer and e.spent_on = expense_date then return e.version; end if;
  select array_agg(s.user_id) into participants from wallet_private.shares s where s.expense_id = eid;
  update wallet_private.expenses x set description = trim(title), amount = total, paid_by = payer, spent_on = expense_date,
    version = x.version + 1, updated_at = now(), updated_by = actor where x.id = eid;
  if e.amount <> total then perform wallet_private.split_expense(eid, participants); end if;
  perform wallet_private.log_activity(gid, actor, 'expense_edited', eid, jsonb_build_object(
    'before', jsonb_build_object('description', e.description, 'amount', e.amount, 'paid_by', e.paid_by, 'spent_on', e.spent_on),
    'after',  jsonb_build_object('description', trim(title), 'amount', total, 'paid_by', payer, 'spent_on', expense_date)));
  return e.version + 1;
end $$;

-- Deleting an expense (kept in the database, hidden from balances) ---------------------------
create or replace function wallet_private.wallet_delete_expense(gid uuid, eid uuid, expected_version integer) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select * into e from wallet_private.expenses x where x.id = eid and x.group_id = gid;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.deleted_at is not null then
    if e.deleted_by = actor then return; end if;
    raise exception 'This expense was already deleted. Refresh the group.';
  end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can delete it.';
  end if;
  if expected_version is distinct from e.version then raise exception 'Someone changed this expense in the meantime. Refresh the group and try again.'; end if;
  update wallet_private.expenses x set deleted_at = now(), deleted_by = actor, version = x.version + 1 where x.id = eid;
  perform wallet_private.log_activity(gid, actor, 'expense_deleted', eid,
    jsonb_build_object('description', e.description, 'amount', e.amount, 'paid_by', e.paid_by));
end $$;

-- Including every current member in one earlier expense ----------------------------------------
create or replace function wallet_private.wallet_share_with_everyone(gid uuid, expense_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype; everyone uuid[]; current_count bigint;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select * into e from wallet_private.expenses x where x.id = wallet_share_with_everyone.expense_id and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can change this split.';
  end if;
  select array_agg(m.user_id) into everyone from wallet_private.members m where m.group_id = gid;
  select count(*) into current_count from wallet_private.shares s where s.expense_id = e.id;
  if current_count = array_length(everyone, 1) then return; end if;
  perform wallet_private.split_expense(e.id, everyone);
  update wallet_private.expenses x set version = x.version + 1, updated_at = now(), updated_by = actor where x.id = e.id;
  perform wallet_private.log_activity(gid, actor, 'expense_shared_with_everyone', e.id,
    jsonb_build_object('description', e.description, 'amount', e.amount, 'members', array_length(everyone, 1)));
end $$;

-- Repayments: the recipient confirms what the payer records ---------------------------------
create or replace function wallet_private.wallet_settle(gid uuid, settlement_id uuid, from_user uuid, to_user uuid, total bigint) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); new_status text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if settlement_id is null or total is null or total not between 1 and 1000000000000 or from_user = to_user or (actor <> from_user and actor <> to_user) then
    raise exception 'Record a positive repayment involving yourself and another member.';
  end if;
  if not exists(select 1 from wallet_private.members where group_id = gid and user_id = from_user)
     or not exists(select 1 from wallet_private.members where group_id = gid and user_id = to_user) then
    raise exception 'Both people must belong to this group.';
  end if;
  if exists(select 1 from wallet_private.settlements where id = settlement_id) then
    if not exists(select 1 from wallet_private.settlements where id = settlement_id and created_by = actor and group_id = gid
                  and sender = from_user and recipient = to_user and amount = total) then
      raise exception 'This repayment request was already saved with different details.';
    end if;
    return settlement_id;
  end if;
  -- Saying you received money cannot help you, so it counts at once. Saying you paid waits for the recipient.
  new_status := case when actor = to_user then 'confirmed' else 'pending' end;
  insert into wallet_private.settlements(id,group_id,sender,recipient,amount,created_by,created_at,status,responded_at,responded_by)
  values (settlement_id, gid, from_user, to_user, total, actor, now(), new_status,
          case when new_status = 'confirmed' then now() end, case when new_status = 'confirmed' then actor end);
  perform wallet_private.log_activity(gid, actor, 'repayment_recorded', settlement_id,
    jsonb_build_object('sender', from_user, 'recipient', to_user, 'amount', total, 'status', new_status));
  return settlement_id;
end $$;

create or replace function wallet_private.wallet_respond_settlement(gid uuid, sid uuid, response text) returns text
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); s wallet_private.settlements%rowtype; target text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  target := case response when 'confirm' then 'confirmed' when 'decline' then 'declined' when 'cancel' then 'cancelled' end;
  if target is null then raise exception 'Choose confirm, decline, or cancel.'; end if;
  select * into s from wallet_private.settlements x where x.id = sid and x.group_id = gid;
  if not found then raise exception 'This repayment no longer exists. Refresh the group.'; end if;
  if target in ('confirmed','declined') and s.recipient <> actor then raise exception 'Only the person who received the repayment can confirm or decline it.'; end if;
  if target = 'cancelled' and s.created_by <> actor then raise exception 'Only the person who recorded this repayment can cancel it.'; end if;
  if s.status = target and s.responded_by = actor then return target; end if;
  if s.status <> 'pending' then raise exception 'This repayment was already handled. Refresh the group.'; end if;
  update wallet_private.settlements x set status = target, responded_at = now(), responded_by = actor where x.id = sid;
  perform wallet_private.log_activity(gid, actor, 'repayment_' || target, sid,
    jsonb_build_object('sender', s.sender, 'recipient', s.recipient, 'amount', s.amount));
  return target;
end $$;

-- Reads -------------------------------------------------------------------------------------
create or replace function wallet_private.wallet_group(gid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid);
begin
  return jsonb_build_object(
    'group', (select to_jsonb(g) from wallet_private.groups g where id = gid),
    'members', coalesce((select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'role', m.role, 'joined_at', m.joined_at,
        'name', coalesce(nullif(u.raw_user_meta_data->>'display_name', ''), 'Member')) order by m.joined_at, m.user_id)
      from wallet_private.members m join auth.users u on u.id = m.user_id where m.group_id = gid), '[]'::jsonb),
    'expenses', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'description', e.description, 'amount', e.amount,
        'paid_by', e.paid_by, 'spent_on', e.spent_on, 'created_by', e.created_by, 'created_at', e.created_at,
        'share_mode', e.share_mode, 'version', e.version, 'updated_at', e.updated_at) order by e.spent_on desc, e.created_at desc)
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

create or replace function wallet_private.wallet_dashboard() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer(); address text;
begin
  select lower(email) into address from auth.users where id = actor;
  return jsonb_build_object(
    'groups', coalesce((select jsonb_agg(row_to_json(g) order by g.created_at desc)
      from (select x.id, x.name, x.currency, x.created_at, m.role,
        (select count(*) from wallet_private.members mm where mm.group_id = x.id) as member_count,
        (select count(*) from wallet_private.settlements s where s.group_id = x.id and s.recipient = actor and s.status = 'pending') as awaiting_me
        from wallet_private.groups x join wallet_private.members m on m.group_id = x.id where m.user_id = actor) g), '[]'::jsonb),
    'invitations', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'group_name', g.name, 'expires_at', i.expires_at))
      from wallet_private.invitations i join wallet_private.groups g on g.id = i.group_id
      where i.email = address and i.accepted_at is null and i.expires_at > now()), '[]'::jsonb)
  );
end $$;

create or replace function wallet_private.wallet_setup_version() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  perform wallet_private.viewer();
  return 3;
end $$;

-- Public entry points: small SECURITY INVOKER wrappers, as in the hardening migration -------
create or replace function public.wallet_update_expense(gid uuid, eid uuid, expected_version integer, title text, total bigint, payer uuid, expense_date date) returns integer
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_update_expense(gid, eid, expected_version, title, total, payer, expense_date)
$$;
create or replace function public.wallet_delete_expense(gid uuid, eid uuid, expected_version integer) returns void
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_delete_expense(gid, eid, expected_version)
$$;
create or replace function public.wallet_respond_settlement(gid uuid, sid uuid, response text) returns text
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_respond_settlement(gid, sid, response)
$$;

-- Grants ------------------------------------------------------------------------------------
revoke all on function wallet_private.log_activity(uuid,uuid,text,uuid,jsonb),
  wallet_private.split_expense(uuid,uuid[]), wallet_private.is_admin(uuid,uuid)
  from public, anon, authenticated;
revoke all on function wallet_private.wallet_update_expense(uuid,uuid,integer,text,bigint,uuid,date),
  wallet_private.wallet_delete_expense(uuid,uuid,integer), wallet_private.wallet_respond_settlement(uuid,uuid,text),
  public.wallet_update_expense(uuid,uuid,integer,text,bigint,uuid,date),
  public.wallet_delete_expense(uuid,uuid,integer), public.wallet_respond_settlement(uuid,uuid,text)
  from public, anon;
grant execute on function wallet_private.wallet_update_expense(uuid,uuid,integer,text,bigint,uuid,date),
  wallet_private.wallet_delete_expense(uuid,uuid,integer), wallet_private.wallet_respond_settlement(uuid,uuid,text),
  public.wallet_update_expense(uuid,uuid,integer,text,bigint,uuid,date),
  public.wallet_delete_expense(uuid,uuid,integer), public.wallet_respond_settlement(uuid,uuid,text)
  to authenticated;

notify pgrst, 'reload schema';
commit;
