-- Phase 2: custom splits, leaving and removing members, admin roles.
--   * wallet_save_expense creates or edits an expense with any split between current members
--     (equal between some people, or exact amounts). The server checks every share.
--   * Members can leave, and admins can remove members, once that person's balance is zero and
--     no repayment involving them is waiting. Their history stays; they can be invited back.
--   * Expenses involving someone who left can be renamed but not otherwise changed or deleted,
--     so a former member's settled balance never moves.
--   * Admins can make other members admins; a group always keeps at least one admin.
-- Apply after 20261210000100_phase1_trustworthy_money.sql. Safe to run again.
begin;

alter table wallet_private.members
  add column if not exists left_at timestamptz,
  add column if not exists removed_by uuid references auth.users(id);

-- Helpers -----------------------------------------------------------------------------------
create or replace function wallet_private.is_active(gid uuid, uid uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from wallet_private.members where group_id = gid and user_id = uid and left_at is null);
$$;

create or replace function wallet_private.require_member(gid uuid, admin_only boolean default false) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer();
begin
  if not exists (select 1 from wallet_private.members where group_id = gid and user_id = actor and left_at is null and (not admin_only or role = 'admin')) then
    raise exception 'You do not have access to this group.';
  end if;
  return actor;
end $$;

create or replace function wallet_private.is_admin(gid uuid, actor uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from wallet_private.members where group_id = gid and user_id = actor and role = 'admin' and left_at is null);
$$;

-- A member's balance in paise: positive means they are owed money.
create or replace function wallet_private.balance_of(gid uuid, uid uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select (
      coalesce((select sum(e.amount) from wallet_private.expenses e where e.group_id = gid and e.paid_by = uid and e.deleted_at is null), 0)
    - coalesce((select sum(s.amount) from wallet_private.shares s join wallet_private.expenses e on e.id = s.expense_id
                where e.group_id = gid and e.deleted_at is null and s.user_id = uid), 0)
    + coalesce((select sum(x.amount) from wallet_private.settlements x where x.group_id = gid and x.sender = uid and x.status = 'confirmed'), 0)
    - coalesce((select sum(x.amount) from wallet_private.settlements x where x.group_id = gid and x.recipient = uid and x.status = 'confirmed'), 0)
  )::bigint;
$$;

-- True when an expense's payer or anyone sharing it has left the group.
create or replace function wallet_private.touches_former(eid uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(
    select 1 from wallet_private.expenses e join wallet_private.members m on m.group_id = e.group_id
    where e.id = eid and m.left_at is not null
      and (m.user_id = e.paid_by or m.user_id in (select s.user_id from wallet_private.shares s where s.expense_id = eid)));
$$;

-- Validates a split: current members only, whole paise, no duplicates, adds up to the total.
create or replace function wallet_private.check_splits(gid uuid, total bigint, splits jsonb)
returns void language plpgsql stable security definer set search_path = '' as $$
declare item jsonb; share_total bigint := 0; positive int := 0;
begin
  if jsonb_typeof(splits) is distinct from 'array' or jsonb_array_length(splits) not between 1 and 100 then
    raise exception 'Choose who shares this expense.';
  end if;
  for item in select value from jsonb_array_elements(splits) loop
    if jsonb_typeof(item) <> 'object' or (item->>'user_id') is null
       or (item->>'user_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'Each share needs a group member.';
    end if;
    if (item->>'amount') is null or (item->>'amount') !~ '^[0-9]{1,13}$' then raise exception 'Each share must be a whole number of paise.'; end if;
    if not wallet_private.is_active(gid, (item->>'user_id')::uuid) then raise exception 'Shares must belong to current group members.'; end if;
    share_total := share_total + (item->>'amount')::bigint;
    if (item->>'amount')::bigint > 0 then positive := positive + 1; end if;
  end loop;
  if (select count(distinct lower(value->>'user_id')) from jsonb_array_elements(splits)) <> jsonb_array_length(splits) then
    raise exception 'A person cannot appear twice in a split.';
  end if;
  if positive = 0 then raise exception 'At least one person must share the cost.'; end if;
  if share_total <> total then
    raise exception 'The shares add up to %, but the expense is %. Make them match.',
      to_char(share_total / 100.0, 'FM999999999990.00'), to_char(total / 100.0, 'FM999999999990.00');
  end if;
end $$;

create or replace function wallet_private.same_shares(eid uuid, splits jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
  select not exists(
      select s.user_id, s.amount from wallet_private.shares s where s.expense_id = eid
      except select (value->>'user_id')::uuid, (value->>'amount')::bigint from jsonb_array_elements(splits))
    and not exists(
      select (value->>'user_id')::uuid, (value->>'amount')::bigint from jsonb_array_elements(splits)
      except select s.user_id, s.amount from wallet_private.shares s where s.expense_id = eid);
$$;

create or replace function wallet_private.shares_json(eid uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('user_id', s.user_id, 'amount', s.amount) order by s.user_id), '[]'::jsonb)
  from wallet_private.shares s where s.expense_id = eid;
$$;

-- Equal split between the given current members, in joining order.
create or replace function wallet_private.equal_splits(gid uuid, total bigint, participants uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('user_id', p.user_id,
      'amount', total / p.n + case when p.position <= total % p.n then 1 else 0 end) order by p.position), '[]'::jsonb)
  from (select m.user_id, row_number() over (order by m.joined_at, m.user_id) as position, count(*) over () as n
        from wallet_private.members m where m.group_id = gid and m.left_at is null and m.user_id = any(participants)) p;
$$;

create or replace function wallet_private.split_mode(splits jsonb, everyone int)
returns text language sql immutable set search_path = '' as $$
  select case when jsonb_array_length(splits) = everyone
    and (select max((value->>'amount')::bigint) - min((value->>'amount')::bigint) from jsonb_array_elements(splits)) <= 1
    then 'everyone' else 'selected' end;
$$;

-- Create (expected_version null) or edit an expense with an explicit split ------------------
create or replace function wallet_private.wallet_save_expense(gid uuid, eid uuid, expected_version integer, title text, total bigint, payer uuid, expense_date date, splits jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype; everyone int; mode text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if eid is null or title is null or length(trim(title)) not between 1 and 160 or total is null or total not between 1 and 1000000000000 or expense_date is null then
    raise exception 'Check the expense description, amount, and date.';
  end if;
  if jsonb_typeof(splits) is distinct from 'array' or exists(select 1 from jsonb_array_elements(splits) v
       where jsonb_typeof(v.value) <> 'object' or coalesce(v.value->>'amount', '') !~ '^[0-9]{1,13}$'
          or coalesce(v.value->>'user_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    raise exception 'Each share needs a group member and a whole number of paise.';
  end if;
  select count(*) into everyone from wallet_private.members where group_id = gid and left_at is null;

  if expected_version is null then
    if payer is null or not wallet_private.is_active(gid, payer) then raise exception 'The payer must be a current group member.'; end if;
    perform wallet_private.check_splits(gid, total, splits);
    mode := wallet_private.split_mode(splits, everyone);
    select * into e from wallet_private.expenses x where x.id = eid;
    if found then
      -- A retried create succeeds once; anything different is refused.
      if e.group_id = gid and e.created_by = actor and e.deleted_at is null and e.version = 1 and e.description = trim(title)
         and e.amount = total and e.paid_by = payer and e.spent_on = expense_date and wallet_private.same_shares(eid, splits) then
        return 1;
      end if;
      raise exception 'This expense request was already saved with different details. Refresh the group.';
    end if;
    insert into wallet_private.expenses(id,group_id,description,amount,paid_by,spent_on,created_by,created_at,share_mode)
    values (eid, gid, trim(title), total, payer, expense_date, actor, now(), mode);
    insert into wallet_private.shares(expense_id,user_id,amount)
    select eid, (value->>'user_id')::uuid, (value->>'amount')::bigint from jsonb_array_elements(splits);
    perform wallet_private.log_activity(gid, actor, 'expense_added', eid,
      jsonb_build_object('description', trim(title), 'amount', total, 'paid_by', payer, 'people', jsonb_array_length(splits)));
    return 1;
  end if;

  select * into e from wallet_private.expenses x where x.id = eid and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can change it.';
  end if;
  if e.version = expected_version + 1 and e.updated_by = actor and e.description = trim(title) and e.amount = total
     and e.paid_by = payer and e.spent_on = expense_date and wallet_private.same_shares(eid, splits) then
    return e.version;
  end if;
  if expected_version is distinct from e.version then raise exception 'Someone changed this expense in the meantime. Refresh the group and try again.'; end if;
  if e.description = trim(title) and e.amount = total and e.paid_by = payer and e.spent_on = expense_date and wallet_private.same_shares(eid, splits) then
    return e.version;
  end if;
  if (e.amount <> total or e.paid_by <> payer or not wallet_private.same_shares(eid, splits)) and wallet_private.touches_former(eid) then
    raise exception 'This expense involves someone who has left the group, so only its description and date can change.';
  end if;
  -- An unchanged payer or split was checked when it was saved; anything new must involve current members.
  if payer is distinct from e.paid_by and (payer is null or not wallet_private.is_active(gid, payer)) then
    raise exception 'The payer must be a current group member.';
  end if;
  if e.amount <> total or not wallet_private.same_shares(eid, splits) then perform wallet_private.check_splits(gid, total, splits); end if;
  mode := case when wallet_private.same_shares(eid, splits) then e.share_mode else wallet_private.split_mode(splits, everyone) end;
  perform wallet_private.log_activity(gid, actor, 'expense_edited', eid, jsonb_build_object(
    'before', jsonb_build_object('description', e.description, 'amount', e.amount, 'paid_by', e.paid_by, 'spent_on', e.spent_on),
    'after',  jsonb_build_object('description', trim(title), 'amount', total, 'paid_by', payer, 'spent_on', expense_date),
    'split_changed', not wallet_private.same_shares(eid, splits)));
  update wallet_private.expenses x set description = trim(title), amount = total, paid_by = payer, spent_on = expense_date,
    share_mode = mode, version = x.version + 1, updated_at = now(), updated_by = actor where x.id = eid;
  delete from wallet_private.shares s where s.expense_id = eid;
  insert into wallet_private.shares(expense_id,user_id,amount)
  select eid, (value->>'user_id')::uuid, (value->>'amount')::bigint from jsonb_array_elements(splits);
  return e.version + 1;
end $$;

-- Earlier entry points now use the checked save above -------------------------------------
create or replace function wallet_private.wallet_add_shared_expense(gid uuid, expense_id uuid, title text, total bigint, payer uuid, expense_date date, splits jsonb, mode text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); everyone uuid[];
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if mode is distinct from 'everyone' then raise exception 'Use wallet_save_expense to choose who shares an expense.'; end if;
  if exists(select 1 from wallet_private.expenses x where x.id = expense_id) then
    -- Retry of an earlier request: keep the shares it was saved with.
    perform wallet_private.wallet_save_expense(gid, expense_id, null, title, total, payer, expense_date, wallet_private.shares_json(expense_id));
    return expense_id;
  end if;
  select array_agg(user_id) into everyone from wallet_private.members where group_id = gid and left_at is null;
  perform wallet_private.wallet_save_expense(gid, expense_id, null, title, total, payer, expense_date, wallet_private.equal_splits(gid, total, everyone));
  return expense_id;
end $$;

create or replace function wallet_private.wallet_update_expense(gid uuid, eid uuid, expected_version integer, title text, total bigint, payer uuid, expense_date date) returns integer
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); old_total bigint; participants uuid[]; next_splits jsonb;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select x.amount into old_total from wallet_private.expenses x where x.id = eid and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  select array_agg(s.user_id) into participants from wallet_private.shares s where s.expense_id = eid;
  next_splits := case when old_total = total then wallet_private.shares_json(eid) else wallet_private.equal_splits(gid, total, participants) end;
  return wallet_private.wallet_save_expense(gid, eid, expected_version, title, total, payer, expense_date, next_splits);
end $$;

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
  if wallet_private.touches_former(eid) then raise exception 'This expense involves someone who has left the group, so it cannot be deleted.'; end if;
  update wallet_private.expenses x set deleted_at = now(), deleted_by = actor, version = x.version + 1 where x.id = eid;
  perform wallet_private.log_activity(gid, actor, 'expense_deleted', eid,
    jsonb_build_object('description', e.description, 'amount', e.amount, 'paid_by', e.paid_by));
end $$;

create or replace function wallet_private.wallet_share_with_everyone(gid uuid, expense_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); e wallet_private.expenses%rowtype; everyone uuid[];
begin
  perform 1 from wallet_private.groups where id = gid for update;
  select * into e from wallet_private.expenses x where x.id = wallet_share_with_everyone.expense_id and x.group_id = gid and x.deleted_at is null;
  if not found then raise exception 'This expense no longer exists. Refresh the group.'; end if;
  if e.created_by <> actor and not wallet_private.is_admin(gid, actor) then
    raise exception 'Only the person who added this expense or a group admin can change this split.';
  end if;
  select array_agg(m.user_id) into everyone from wallet_private.members m where m.group_id = gid and m.left_at is null;
  if wallet_private.same_shares(e.id, wallet_private.equal_splits(gid, e.amount, everyone)) then return; end if;
  if wallet_private.touches_former(e.id) then raise exception 'This expense involves someone who has left the group, so its split cannot change.'; end if;
  perform wallet_private.split_expense(e.id, everyone);
  update wallet_private.expenses x set share_mode = 'everyone', version = x.version + 1, updated_at = now(), updated_by = actor where x.id = e.id;
  perform wallet_private.log_activity(gid, actor, 'expense_shared_with_everyone', e.id,
    jsonb_build_object('description', e.description, 'amount', e.amount, 'members', array_length(everyone, 1)));
end $$;

-- split_expense now uses current members only.
create or replace function wallet_private.split_expense(eid uuid, participants uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare gid uuid; total bigint;
begin
  select e.group_id, e.amount into gid, total from wallet_private.expenses e where e.id = eid;
  if jsonb_array_length(wallet_private.equal_splits(gid, total, participants)) = 0 then raise exception 'An expense needs at least one participant.'; end if;
  delete from wallet_private.shares s where s.expense_id = eid;
  insert into wallet_private.shares(expense_id,user_id,amount)
  select eid, (value->>'user_id')::uuid, (value->>'amount')::bigint from jsonb_array_elements(wallet_private.equal_splits(gid, total, participants));
end $$;

create or replace function wallet_private.wallet_settle(gid uuid, settlement_id uuid, from_user uuid, to_user uuid, total bigint) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); new_status text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if settlement_id is null or total is null or total not between 1 and 1000000000000 or from_user = to_user or (actor <> from_user and actor <> to_user) then
    raise exception 'Record a positive repayment involving yourself and another member.';
  end if;
  if exists(select 1 from wallet_private.settlements where id = settlement_id) then
    if not exists(select 1 from wallet_private.settlements where id = settlement_id and created_by = actor and group_id = gid
                  and sender = from_user and recipient = to_user and amount = total) then
      raise exception 'This repayment request was already saved with different details.';
    end if;
    return settlement_id;
  end if;
  if not wallet_private.is_active(gid, from_user) or not wallet_private.is_active(gid, to_user) then
    raise exception 'Both people must be current group members.';
  end if;
  new_status := case when actor = to_user then 'confirmed' else 'pending' end;
  insert into wallet_private.settlements(id,group_id,sender,recipient,amount,created_by,created_at,status,responded_at,responded_by)
  values (settlement_id, gid, from_user, to_user, total, actor, now(), new_status,
          case when new_status = 'confirmed' then now() end, case when new_status = 'confirmed' then actor end);
  perform wallet_private.log_activity(gid, actor, 'repayment_recorded', settlement_id,
    jsonb_build_object('sender', from_user, 'recipient', to_user, 'amount', total, 'status', new_status));
  return settlement_id;
end $$;

-- Membership --------------------------------------------------------------------------------
create or replace function wallet_private.wallet_invite(gid uuid, invite_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid, true); address text := lower(trim(invite_email));
begin
  if address is null or length(address) > 254 or address !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Enter a valid email address.'; end if;
  if exists(select 1 from auth.users u join wallet_private.members m on m.user_id = u.id
            where m.group_id = gid and m.left_at is null and lower(u.email) = address) then
    raise exception 'That person is already a member.';
  end if;
  insert into wallet_private.invitations(group_id,email,invited_by) values (gid, address, actor)
  on conflict (group_id,email) do update set invited_by = actor, expires_at = now() + interval '14 days', accepted_at = null;
end $$;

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
  -- A former member who is invited again rejoins with a fresh start date.
  insert into wallet_private.members as m (group_id,user_id,role,joined_at) values (invitation.group_id, actor, 'member', now())
  on conflict (group_id,user_id) do update set left_at = null, removed_by = null, role = 'member', joined_at = now()
  where m.left_at is not null;
  joined := found;
  update wallet_private.invitations set accepted_at = now() where id = invitation_id;
  if joined then perform wallet_private.log_activity(invitation.group_id, actor, 'member_joined', null, '{}'::jsonb); end if;
  return invitation.group_id;
end $$;

-- Leave (member = yourself) or remove someone (admins only).
create or replace function wallet_private.wallet_remove_member(gid uuid, member uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid); target wallet_private.members%rowtype; owed bigint;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if member <> actor and not wallet_private.is_admin(gid, actor) then raise exception 'Only a group admin can remove someone.'; end if;
  select * into target from wallet_private.members m where m.group_id = gid and m.user_id = member;
  if not found then raise exception 'That person is not in this group.'; end if;
  if target.left_at is not null then
    if target.removed_by = actor then return; end if;
    raise exception 'That person has already left this group.';
  end if;
  if exists(select 1 from wallet_private.settlements s where s.group_id = gid and s.status = 'pending' and member in (s.sender, s.recipient)) then
    raise exception 'A repayment involving this person is waiting for confirmation. Confirm, decline, or cancel it first.';
  end if;
  owed := wallet_private.balance_of(gid, member);
  if owed <> 0 then
    raise exception '% must settle up first: % % ₹%.',
      case when member = actor then 'You' else 'They' end,
      case when member = actor then 'you' else 'they' end,
      case when owed > 0 then 'are owed' else 'owe' end,
      to_char(abs(owed) / 100.0, 'FM999999999990.00');
  end if;
  if (select count(*) from wallet_private.members where group_id = gid and left_at is null) = 1 then
    raise exception 'The last member cannot leave the group.';
  end if;
  if target.role = 'admin' and (select count(*) from wallet_private.members where group_id = gid and left_at is null and role = 'admin') = 1 then
    raise exception 'Make someone else an admin first, so the group keeps an admin.';
  end if;
  update wallet_private.members m set left_at = now(), removed_by = actor where m.group_id = gid and m.user_id = member;
  perform wallet_private.log_activity(gid, actor, case when member = actor then 'member_left' else 'member_removed' end, null,
    jsonb_build_object('member', member));
end $$;

create or replace function wallet_private.wallet_set_role(gid uuid, member uuid, new_role text) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid, true); old_role text;
begin
  perform 1 from wallet_private.groups where id = gid for update;
  if new_role not in ('admin','member') then raise exception 'Choose admin or member.'; end if;
  select m.role into old_role from wallet_private.members m where m.group_id = gid and m.user_id = member and m.left_at is null;
  if not found then raise exception 'That person is not in this group.'; end if;
  if old_role = new_role then return; end if;
  if new_role = 'member' and (select count(*) from wallet_private.members where group_id = gid and left_at is null and role = 'admin') = 1 then
    raise exception 'A group needs at least one admin.';
  end if;
  update wallet_private.members m set role = new_role where m.group_id = gid and m.user_id = member;
  perform wallet_private.log_activity(gid, actor, 'role_changed', null, jsonb_build_object('member', member, 'role', new_role));
end $$;

-- Reads -------------------------------------------------------------------------------------
create or replace function wallet_private.wallet_group(gid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid);
begin
  return jsonb_build_object(
    'group', (select to_jsonb(g) from wallet_private.groups g where id = gid),
    'members', coalesce((select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'role', m.role, 'joined_at', m.joined_at, 'left_at', m.left_at,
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
        (select count(*) from wallet_private.members mm where mm.group_id = x.id and mm.left_at is null) as member_count,
        (select count(*) from wallet_private.settlements s where s.group_id = x.id and s.recipient = actor and s.status = 'pending') as awaiting_me,
        wallet_private.balance_of(x.id, actor) as my_balance
        from wallet_private.groups x join wallet_private.members m on m.group_id = x.id where m.user_id = actor and m.left_at is null) g), '[]'::jsonb),
    'invitations', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'group_name', g.name, 'expires_at', i.expires_at))
      from wallet_private.invitations i join wallet_private.groups g on g.id = i.group_id
      where i.email = address and i.accepted_at is null and i.expires_at > now()), '[]'::jsonb)
  );
end $$;

create or replace function wallet_private.wallet_setup_version() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  perform wallet_private.viewer();
  return 4;
end $$;

-- Public entry points -------------------------------------------------------------------------
create or replace function public.wallet_save_expense(gid uuid, eid uuid, expected_version integer, title text, total bigint, payer uuid, expense_date date, splits jsonb) returns integer
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_save_expense(gid, eid, expected_version, title, total, payer, expense_date, splits)
$$;
create or replace function public.wallet_remove_member(gid uuid, member uuid) returns void
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_remove_member(gid, member)
$$;
create or replace function public.wallet_set_role(gid uuid, member uuid, new_role text) returns void
language sql security invoker set search_path = '' as $$
  select wallet_private.wallet_set_role(gid, member, new_role)
$$;

-- Grants ------------------------------------------------------------------------------------
revoke all on function wallet_private.is_active(uuid,uuid), wallet_private.balance_of(uuid,uuid), wallet_private.touches_former(uuid),
  wallet_private.check_splits(uuid,bigint,jsonb), wallet_private.same_shares(uuid,jsonb), wallet_private.shares_json(uuid),
  wallet_private.equal_splits(uuid,bigint,uuid[]), wallet_private.split_mode(jsonb,integer)
  from public, anon, authenticated;
revoke all on function wallet_private.wallet_save_expense(uuid,uuid,integer,text,bigint,uuid,date,jsonb),
  wallet_private.wallet_remove_member(uuid,uuid), wallet_private.wallet_set_role(uuid,uuid,text),
  public.wallet_save_expense(uuid,uuid,integer,text,bigint,uuid,date,jsonb),
  public.wallet_remove_member(uuid,uuid), public.wallet_set_role(uuid,uuid,text)
  from public, anon;
grant execute on function wallet_private.wallet_save_expense(uuid,uuid,integer,text,bigint,uuid,date,jsonb),
  wallet_private.wallet_remove_member(uuid,uuid), wallet_private.wallet_set_role(uuid,uuid,text),
  public.wallet_save_expense(uuid,uuid,integer,text,bigint,uuid,date,jsonb),
  public.wallet_remove_member(uuid,uuid), public.wallet_set_role(uuid,uuid,text)
  to authenticated;

notify pgrst, 'reload schema';
commit;
