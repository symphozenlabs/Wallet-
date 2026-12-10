// Phase 3 invitation and group-creation limits, on a throwaway PGlite database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const migration=name=>readFile(new URL(`../supabase/migrations/${name}`,import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [A,B]=[id(1),id(2)];

const db=new PGlite();
await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}');create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;`);
for(const [user,email] of [[A,'a@example.com'],[B,'b@example.com']])await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[user,email]);
for(const file of ['001_wallet.sql','002_everyone_splits.sql','20261004000100_security_hardening.sql','20261210000100_phase1_trustworthy_money.sql','20261210000200_phase2_splits_and_membership.sql'])await db.exec(await migration(file));
const phase3=await migration('20261210000300_phase3_invitation_limits.sql');
await db.exec(phase3);await db.exec(phase3);

async function as(user){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);await db.exec('set role authenticated');}
async function call(fn,args){const params=args.map((_,i)=>`$${i+1}`).join(',');return Object.values((await db.query(`select public.${fn}(${params}) as r`,args)).rows[0])[0];}
const invite=(gid,email)=>call('wallet_invite',[gid,email]);
// Moves every recorded send back in time, as if it happened earlier.
const age=async interval=>{await db.exec('reset role');await db.query(`update wallet_private.invitation_sends set created_at=created_at-$1::interval`,[interval]);await db.query(`update wallet_private.groups set created_at=created_at-$1::interval`,[interval]);};

test('reports database version 5 and new groups record their creator joining',async()=>{
  await as(A);assert.equal(await call('wallet_setup_version',[]),5);
  const gid=await call('wallet_create_group',['Trip']);
  assert.deepEqual((await call('wallet_group',[gid])).activity.map(a=>a.kind),['member_joined']);
});

test('the same address waits 10 minutes before being invited to the same group again',async()=>{
  await as(A);const gid=await call('wallet_create_group',['Resend']);
  await invite(gid,'friend@example.com');
  await assert.rejects(()=>invite(gid,' FRIEND@example.com '),/wait 10 minutes/);
  await age('11 minutes');await as(A);
  await invite(gid,'friend@example.com');
});

test('one person can send at most 20 invitations a day',async()=>{
  await age('25 hours');await as(A);const gid=await call('wallet_create_group',['Many']);
  for(let i=0;i<20;i++)await invite(gid,`person${i}@example.com`);
  await assert.rejects(()=>invite(gid,'person20@example.com'),/maximum of 20 invitations/);
  await as(B);const other=await call('wallet_create_group',['Other']);await invite(other,'person20@example.com');
  await age('25 hours');await as(A);await invite(gid,'person20@example.com');
});

test('one address can receive at most 5 invitations a day',async()=>{
  await age('25 hours');await as(A);
  const groups=[];for(let i=0;i<6;i++)groups.push(await call('wallet_create_group',[`Target ${i}`]));
  for(let i=0;i<5;i++)await invite(groups[i],'target@example.com');
  await assert.rejects(()=>invite(groups[5],'target@example.com'),/too many invitations today/);
});

test('a group can hold at most 50 pending invitations',async()=>{
  await age('25 hours');await as(A);const gid=await call('wallet_create_group',['Big']);
  await db.exec('reset role');
  await db.query(`insert into wallet_private.invitations(group_id,email,invited_by) select $1,'bulk'||n||'@example.com',$2 from generate_series(1,50) n`,[gid,A]);
  await as(A);await assert.rejects(()=>invite(gid,'one-more@example.com'),/50 pending invitations/);
  await invite(gid,'bulk1@example.com'); // re-sending an existing pending invitation is still allowed
});

test('one person can create at most 10 groups a day',async()=>{
  await age('25 hours');await as(B);
  for(let i=0;i<10;i++)await call('wallet_create_group',[`G${i}`]);
  await assert.rejects(()=>call('wallet_create_group',['G10']),/10 groups today/);
});

test('the send log stays closed to app roles',async()=>{
  await as(A);await assert.rejects(()=>db.query('select * from wallet_private.invitation_sends'),/permission denied/);
  await db.exec('reset role;set role anon');await assert.rejects(()=>db.query("select public.wallet_invite($1,'x@example.com')",[id(9)]),/permission denied/);
  await db.exec('reset role');
});
