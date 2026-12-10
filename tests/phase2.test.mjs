// Phase 2 rules, checked on a throwaway PostgreSQL-compatible database (PGlite).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const migration=name=>readFile(new URL(`../supabase/migrations/${name}`,import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [A,B,C,D]=[id(1),id(2),id(3),id(4)];

const db=new PGlite();
await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}');create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;`);
for(const [user,email] of [[A,'a@example.com'],[B,'b@example.com'],[C,'c@example.com'],[D,'d@example.com']])
  await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[user,email]);
for(const file of ['001_wallet.sql','002_everyone_splits.sql','20261004000100_security_hardening.sql','20261210000100_phase1_trustworthy_money.sql'])await db.exec(await migration(file));

// Data saved under Phase 1 rules must survive the upgrade.
async function as(user){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);await db.exec('set role authenticated');}
async function call(fn,args){const params=args.map((_,i)=>`$${i+1}`).join(',');return Object.values((await db.query(`select public.${fn}(${params}) as r`,args)).rows[0])[0];}
async function join(gid,user,email){await as(A);await call('wallet_invite',[gid,email]);await as(user);const dash=await call('wallet_dashboard',[]);await call('wallet_accept_invite',[dash.invitations[0].id]);}
await as(A);const gid=await call('wallet_create_group',['Flat']);
await join(gid,B,'b@example.com');
await as(A);await call('wallet_add_shared_expense',[gid,id(10),'Rent deposit',20000,A,'2026-12-01','[]','everyone']);
await db.exec('reset role');
const phase2=await migration('20261210000200_phase2_splits_and_membership.sql');
await db.exec(phase2);await db.exec(phase2);

const group=()=>call('wallet_group',[gid]);
const save=(eid,version,title,total,payer,splits)=>call('wallet_save_expense',[gid,eid,version,title,total,payer,'2026-12-05',JSON.stringify(splits)]);
async function net(){await as(A);const d=await group();const r={};for(const m of d.members)r[m.user_id]=0;
  for(const e of d.expenses)r[e.paid_by]+=e.amount;for(const s of d.shares)r[s.user_id]-=s.amount;
  for(const s of d.settlements.filter(s=>s.status==='confirmed')){r[s.sender]+=s.amount;r[s.recipient]-=s.amount;}return r;}

test('upgrade keeps existing data and reports version 4',async()=>{
  await as(A);assert.equal(await call('wallet_setup_version',[]),4);
  const d=await group();assert.equal(d.expenses.length,1);assert.deepEqual(d.shares.map(s=>s.amount),[10000,10000]);
  assert.equal((await call('wallet_dashboard',[])).groups[0].my_balance,10000);
});

test('custom splits: some people, exact amounts, all checked on the server',async()=>{
  await join(gid,C,'c@example.com');
  await as(B);
  assert.equal(await save(id(11),null,'Groceries',9000,B,[{user_id:B,amount:3000},{user_id:C,amount:6000}]),1);
  assert.equal(await save(id(11),null,'Groceries',9000,B,[{user_id:B,amount:3000},{user_id:C,amount:6000}]),1,'retry');
  await assert.rejects(()=>save(id(11),null,'Groceries',9000,B,[{user_id:B,amount:9000}]),/already saved/);
  await assert.rejects(()=>save(id(12),null,'Bad',9000,B,[{user_id:B,amount:3000},{user_id:C,amount:5000}]),/add up to 80\.00/);
  await assert.rejects(()=>save(id(12),null,'Bad',9000,B,[{user_id:B,amount:9000},{user_id:D,amount:0}]),/current group members/);
  await assert.rejects(()=>save(id(12),null,'Bad',9000,B,[{user_id:B,amount:4500},{user_id:B,amount:4500}]),/twice/);
  await assert.rejects(()=>save(id(12),null,'Bad',9000,B,[{user_id:B,amount:'45.5'}]),/whole number/);
  await assert.rejects(()=>save(id(12),null,'Bad',0,B,[{user_id:B,amount:0}]),/amount/);
  await as(A);await assert.rejects(()=>save(id(11),1,'Groceries',9000,B,[{user_id:'nope',amount:9000}]),/whole number of paise/);
  await as(B);
  await assert.rejects(()=>save(id(12),null,'Bad',9000,D,[{user_id:B,amount:9000}]),/payer/);
  const d=await group();const e=d.expenses.find(x=>x.id===id(11));assert.equal(e.share_mode,'selected');
  assert.deepEqual(await net(),{[A]:10000,[B]:-4000,[C]:-6000});
  assert.equal(d.activity[0].details.people,2);
});

test('editing changes the split with version checks; only creator or admin',async()=>{
  await as(C);await assert.rejects(()=>save(id(11),1,'Groceries',9000,B,[{user_id:C,amount:9000}]),/Only the person who added/);
  await as(B);assert.equal(await save(id(11),1,'Groceries',9000,B,[{user_id:A,amount:3000},{user_id:B,amount:3000},{user_id:C,amount:3000}]),2);
  await assert.rejects(()=>save(id(11),1,'Groceries',9000,B,[{user_id:C,amount:9000}]),/changed this expense/);
  const d=await group();assert.equal(d.expenses.find(x=>x.id===id(11)).share_mode,'everyone');
  assert.equal(d.activity[0].kind,'expense_edited');assert.equal(d.activity[0].details.split_changed,true);
  assert.deepEqual(await net(),{[A]:7000,[B]:-4000,[C]:-3000});
});

test('the earlier edit entry point keeps the same people when the amount changes',async()=>{
  await as(B);await save(id(13),null,'Wifi',1000,B,[{user_id:B,amount:500},{user_id:C,amount:500}]);
  assert.equal(await call('wallet_update_expense',[gid,id(13),1,'Wifi',1001,B,'2026-12-05']),2);
  const shares=(await group()).shares.filter(s=>s.expense_id===id(13)).map(s=>[s.user_id,s.amount]).sort();
  assert.deepEqual(shares,[[B,501],[C,500]]);
});

test('nobody can leave or be removed with a balance or a pending repayment',async()=>{
  await as(C);await assert.rejects(()=>call('wallet_remove_member',[gid,C]),/You must settle up first: you owe ₹35\.00/);
  await as(B);await assert.rejects(()=>call('wallet_remove_member',[gid,C]),/Only a group admin/);
  await as(A);await assert.rejects(()=>call('wallet_remove_member',[gid,C]),/They must settle up first: they owe ₹35\.00/);
  await as(C);await call('wallet_settle',[gid,id(20),C,A,3500]);
  assert.deepEqual(await net(),{[A]:7000,[B]:-3500,[C]:-3500},'pending does not count');
  await as(C);await assert.rejects(()=>call('wallet_remove_member',[gid,C]),/waiting for confirmation/);
  await as(A);await call('wallet_respond_settlement',[gid,id(20),'confirm']);
});

test('a settled member can leave; history stays and they lose access',async()=>{
  await as(C);await call('wallet_remove_member',[gid,C]);await assert.rejects(()=>group(),/access/);
  assert.equal((await call('wallet_dashboard',[])).groups.length,0);
  await as(A);const d=await group();
  assert.ok(d.members.find(m=>m.user_id===C).left_at);assert.equal(d.activity[0].kind,'member_left');
  assert.equal((await call('wallet_dashboard',[])).groups[0].member_count,2);
  assert.equal(d.expenses.length,3,'their expenses stay');
});

test('expenses involving a former member cannot change amounts or be deleted',async()=>{
  await as(B);const before=await net();
  await assert.rejects(()=>save(id(11),2,'Groceries',9000,B,[{user_id:A,amount:4500},{user_id:B,amount:4500}]),/current group members|left the group/);
  await assert.rejects(()=>call('wallet_update_expense',[gid,id(11),2,'Groceries',9900,B,'2026-12-05']),/left the group/);
  await assert.rejects(()=>call('wallet_delete_expense',[gid,id(11),2]),/left the group/);
  assert.equal(await call('wallet_update_expense',[gid,id(11),2,'Groceries (Dec)',9000,B,'2026-12-06']),3,'renaming is fine');
  assert.deepEqual(await net(),before);
  await as(B);
  await assert.rejects(()=>call('wallet_add_shared_expense',[gid,id(14),'Lunch',3000,C,'2026-12-05','[]','everyone']),/payer/);
  await assert.rejects(()=>call('wallet_settle',[gid,id(22),B,C,100]),/current group members/);
  await as(A);await assert.rejects(()=>call('wallet_invite',[gid,'b@example.com']),/already a member/);
});

test('new everyone-expenses and include-everyone skip former members',async()=>{
  await as(A);await call('wallet_add_shared_expense',[gid,id(15),'Cleaning',1000,A,'2026-12-07','[]','everyone']);
  await save(id(16),null,'Plants',600,A,[{user_id:A,amount:600}]);
  await call('wallet_share_with_everyone',[gid,id(16)]);
  const d=await group();
  assert.deepEqual(d.shares.filter(s=>s.expense_id===id(15)).map(s=>s.user_id).sort(),[A,B]);
  assert.deepEqual(d.shares.filter(s=>s.expense_id===id(16)).map(s=>s.amount),[300,300]);
});

test('a former member can be invited back and starts fresh',async()=>{
  await as(A);await call('wallet_invite',[gid,'c@example.com']);
  await as(C);const dash=await call('wallet_dashboard',[]);await call('wallet_accept_invite',[dash.invitations[0].id]);
  const d=await group();const c=d.members.find(m=>m.user_id===C);assert.equal(c.left_at,null);assert.equal(c.role,'member');
  assert.equal(d.activity[0].kind,'member_joined');
  assert.equal((await call('wallet_dashboard',[])).groups[0].my_balance,0);
});

test('admins: removal by an admin, at least one admin always',async()=>{
  await as(B);await assert.rejects(()=>call('wallet_set_role',[gid,B,'admin']),/access/);
  await as(A);await assert.rejects(()=>call('wallet_remove_member',[gid,A]),/settle up|admin first/);
  await assert.rejects(()=>call('wallet_set_role',[gid,A,'member']),/at least one admin/);
  await assert.rejects(()=>call('wallet_set_role',[gid,B,'owner']),/admin or member/);
  await call('wallet_set_role',[gid,B,'admin']);await call('wallet_set_role',[gid,B,'admin']);
  await as(B);await call('wallet_remove_member',[gid,C]);await call('wallet_remove_member',[gid,C]);
  await as(A);const d=await group();assert.equal(d.activity[0].kind,'member_removed');assert.equal(d.activity[1].kind,'role_changed');
  await call('wallet_set_role',[gid,A,'member']);
  await as(B);await assert.rejects(()=>call('wallet_set_role',[gid,B,'member']),/at least one admin/);
});

test('the last member cannot leave, and new functions stay closed to outsiders',async()=>{
  await as(A);const solo=await call('wallet_create_group',['Solo']);
  await assert.rejects(()=>call('wallet_remove_member',[solo,A]),/last member/);
  await as(D);
  await assert.rejects(()=>save(id(17),null,'X',100,D,[{user_id:D,amount:100}]),/access/);
  await assert.rejects(()=>call('wallet_remove_member',[gid,A]),/access/);
  await assert.rejects(()=>db.query('select wallet_private.balance_of($1,$2)',[gid,A]),/permission denied/);
  await assert.rejects(()=>db.query("select wallet_private.check_splits($1,1,'[]')",[gid]),/permission denied/);
  await db.exec('reset role;set role anon');
  await assert.rejects(()=>db.query('select public.wallet_set_role($1,$2,$3)',[gid,A,'admin']),/permission denied/);
  await db.exec('reset role');
  const definers=(await db.query("select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname like 'wallet_%' and prosecdef")).rows[0].n;
  assert.equal(definers,1,'only the revoked legacy wallet_add_expense stays SECURITY DEFINER');
});
