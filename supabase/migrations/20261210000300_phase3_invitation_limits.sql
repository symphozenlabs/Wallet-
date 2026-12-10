-- Phase 3: invitation limits, so Wallet cannot be used to send bulk or repeated email.
--   * The same address can be invited to the same group at most once every 10 minutes.
--   * One person can send at most 20 invitations in 24 hours, across all groups.
--   * One address can receive at most 5 invitations in 24 hours, from anyone.
--   * A group can have at most 50 pending invitations.
--   * One person can create at most 10 groups in 24 hours.
-- Apply after 20261210000200_phase2_splits_and_membership.sql. Safe to run again.
begin;

create table if not exists wallet_private.invitation_sends (
  id bigint generated always as identity primary key,
  group_id uuid not null references wallet_private.groups(id),
  invited_by uuid not null references auth.users(id),
  email text not null,
  created_at timestamptz not null default now()
);
create index if not exists wallet_invitation_sends_inviter on wallet_private.invitation_sends(invited_by, created_at desc);
create index if not exists wallet_invitation_sends_email on wallet_private.invitation_sends(email, created_at desc);
create index if not exists wallet_groups_creator on wallet_private.groups(created_by, created_at desc);
alter table wallet_private.invitation_sends enable row level security;
revoke all on wallet_private.invitation_sends from public, anon, authenticated;
drop policy if exists "No direct role access" on wallet_private.invitation_sends;
create policy "No direct role access" on wallet_private.invitation_sends
  for all to anon, authenticated using (false) with check (false);

create or replace function wallet_private.wallet_invite(gid uuid, invite_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.require_member(gid, true); address text := lower(trim(invite_email));
begin
  if address is null or length(address) > 254 or address !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'Enter a valid email address.'; end if;
  if exists(select 1 from auth.users u join wallet_private.members m on m.user_id = u.id
            where m.group_id = gid and m.left_at is null and lower(u.email) = address) then
    raise exception 'That person is already a member.';
  end if;
  -- Serialize invitations per group so the limits below cannot be raced.
  perform 1 from wallet_private.groups where id = gid for update;
  if exists(select 1 from wallet_private.invitation_sends s where s.group_id = gid and s.email = address and s.created_at > now() - interval '10 minutes') then
    raise exception 'This address was invited a few minutes ago. Please wait 10 minutes before sending it again.';
  end if;
  if (select count(*) from wallet_private.invitation_sends s where s.invited_by = actor and s.created_at > now() - interval '24 hours') >= 20 then
    raise exception 'You have sent the maximum of 20 invitations today. Please try again tomorrow.';
  end if;
  if (select count(*) from wallet_private.invitation_sends s where s.email = address and s.created_at > now() - interval '24 hours') >= 5 then
    raise exception 'This address has received too many invitations today. Please try again tomorrow.';
  end if;
  if (select count(*) from wallet_private.invitations i where i.group_id = gid and i.accepted_at is null and i.expires_at > now() and i.email <> address) >= 50 then
    raise exception 'This group has 50 pending invitations. Wait for some to be accepted or expire.';
  end if;
  insert into wallet_private.invitations(group_id,email,invited_by) values (gid, address, actor)
  on conflict (group_id,email) do update set invited_by = actor, expires_at = now() + interval '14 days', accepted_at = null;
  insert into wallet_private.invitation_sends(group_id,invited_by,email) values (gid, actor, address);
end $$;

create or replace function wallet_private.wallet_create_group(group_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := wallet_private.viewer(); gid uuid;
begin
  if group_name is null or length(trim(group_name)) not between 1 and 80 then raise exception 'Enter a group name of 1–80 characters.'; end if;
  if (select count(*) from wallet_private.groups g where g.created_by = actor and g.created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You have created 10 groups today. Please try again tomorrow.';
  end if;
  insert into wallet_private.groups(name,created_by) values (trim(group_name), actor) returning id into gid;
  insert into wallet_private.members(group_id,user_id,role,joined_at) values (gid, actor, 'admin', now());
  perform wallet_private.log_activity(gid, actor, 'member_joined', null, '{}'::jsonb);
  return gid;
end $$;

create or replace function wallet_private.wallet_setup_version() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  perform wallet_private.viewer();
  return 5;
end $$;

notify pgrst, 'reload schema';
commit;
