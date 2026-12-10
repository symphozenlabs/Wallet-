// Phase 1 rules, checked on a throwaway PostgreSQL-compatible database (PGlite).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {balances} from '../lib/money.ts';

const migration=name=>readFile(new URL(`../supabase/migrations/${name}`,import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [A,B,C,D]=[id(1),id(2),id(3),id(4)];

const db=new PGlite();
await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}');create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;`);
for(const [user,email] of [[A,'a@example.com'],[B,'b@example.com'],[C,'c@example.com'],[D,'d@example.com']])
  await db.query(`insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),jsonb_build_object('display_name',$3::text))`,[user,email,email[0].toUpperCase()]);
for(const file of ['001_wallet.sql','002_everyone_splits.sql','20261004000100_security_hardening.sql'])await db.exec(await migration(file));

async function as(user){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);await db.exec('set role authenticated');}
async function call(fn,args){const params=args.map((_,i)=>`$${i+1}`).join(',');return Object.values((await db.query(`select public.${fn}(${params}) as r`,args)).rows[0])[0];}
const group=gid=>call('wallet_group',[gid]);
async function net(gid){const d=await group(gid);const r=balances(d.members.map(m=>m.user_id),d.expenses,d.shares,d.settlements);return {A:r[A]/100,B:r[B]/100,C:(r[C]??0)/100};}
async function join(gid,user,email){await as(A);await call('wallet_invite',[gid,email]);await as(user);const dash=await call('wallet_dashboard',[]);await call('wallet_accept_invite',[dash.invitations.find(i=>i.group_name==='Trip').id]);}
const addExpense=(gid,eid,title,amount,payer)=>call('wallet_add_shared_expense',[gid,eid,title,amount,payer,'2026-12-01','[]','everyone']);

// A database that already has data from before this migration.
await as(A);const legacy=await call('wallet_create_group',['Legacy']);
await addExpense(legacy,id(90),'Old dinner',10000,A);
await db.exec('reset role');
const phase1=await migration('20261210000100_phase1_trustworthy_money.sql');
await db.exec(phase1);await db.exec(phase1); // safe to run again

let gid;

test('existing records are kept and backfilled into history once',async()=>{
  await as(A);const d=await group(legacy);
  assert.equal(d.expenses.length,1);assert.equal(d.expenses[0].version,1);
  assert.deepEqual(d.activity.map(a=>a.kind).sort(),['expense_added','member_joined']);
  assert.equal(await call('wallet_setup_version',[]),3);
});

test('joining keeps earlier expenses and settled balances unchanged',async()=>{
  await as(A);gid=await call('wallet_create_group',['Trip']);
  await join(gid,B,'b@example.com');
  await as(A);await addExpense(gid,id(11),'Dinner',90000,A);
  assert.deepEqual(await net(gid),{A:450,B:-450,C:0});
  await as(A);await call('wallet_settle',[gid,id(21),B,A,45000]); // A says B paid them: counts at once
  assert.deepEqual(await net(gid),{A:0,B:0,C:0});
  await join(gid,C,'c@example.com');
  await as(A);assert.deepEqual(await net(gid),{A:0,B:0,C:0});
  await addExpense(gid,id(12),'Taxi',30000,C);
  assert.deepEqual(await net(gid),{A:-100,B:-100,C:200});
});

test('a repayment recorded by the payer waits for the recipient',async()=>{
  await as(B);await call('wallet_settle',[gid,id(22),B,A,5000000]);
  assert.deepEqual(await net(gid),{A:-100,B:-100,C:200},'pending repayment must not change balances');
  await assert.rejects(()=>call('wallet_respond_settlement',[gid,id(22),'confirm']),/Only the person who received/);
  await as(C);await assert.rejects(()=>call('wallet_respond_settlement',[gid,id(22),'decline']),/Only the person who received/);
  await as(A);assert.equal((await call('wallet_dashboard',[])).groups.find(g=>g.id===gid).awaiting_me,1);
  assert.equal(await call('wallet_respond_settlement',[gid,id(22),'decline']),'declined');
  assert.equal(await call('wallet_respond_settlement',[gid,id(22),'decline']),'declined','retry is harmless');
  await assert.rejects(()=>call('wallet_respond_settlement',[gid,id(22),'confirm']),/already handled/);
  assert.deepEqual(await net(gid),{A:-100,B:-100,C:200});

  await as(B);await call('wallet_settle',[gid,id(23),B,C,10000]);
  await as(C);assert.equal(await call('wallet_respond_settlement',[gid,id(23),'confirm']),'confirmed');
  assert.deepEqual(await net(gid),{A:-100,B:0,C:100});

  await as(A);await call('wallet_settle',[gid,id(24),A,C,10000]);
  assert.equal(await call('wallet_respond_settlement',[gid,id(24),'cancel']),'cancelled');
  await as(C);await assert.rejects(()=>call('wallet_respond_settlement',[gid,id(24),'confirm']),/already handled/);
});

test('only the creator or an admin can edit, with version checks and harmless retries',async()=>{
  await as(B);await addExpense(gid,id(13),'Snacks',3000,B);
  await as(C);await assert.rejects(()=>call('wallet_update_expense',[gid,id(13),1,'Snacks',6000,B,'2026-12-01']),/Only the person who added/);
  await as(B);assert.equal(await call('wallet_update_expense',[gid,id(13),1,'Snacks and water',6000,B,'2026-12-02']),2);
  assert.equal(await call('wallet_update_expense',[gid,id(13),1,'Snacks and water',6000,B,'2026-12-02']),2,'retry');
  await assert.rejects(()=>call('wallet_update_expense',[gid,id(13),1,'Snacks',7000,B,'2026-12-02']),/changed this expense/);
  const d=await group(gid);const shares=d.shares.filter(s=>s.expense_id===id(13)).map(s=>s.amount);
  assert.deepEqual(shares,[2000,2000,2000]);
  await as(A);assert.equal(await call('wallet_update_expense',[gid,id(13),2,'Snacks and water',6000,A,'2026-12-02']),3,'admin may edit');
  await assert.rejects(()=>call('wallet_update_expense',[gid,id(13),3,'Snacks and water',6000,D,'2026-12-02']),/payer must belong/);
});

test('editing an amount keeps the same participants',async()=>{
  await as(A);await call('wallet_update_expense',[gid,id(11),1,'Dinner',100000,A,'2026-12-01']);
  const d=await group(gid);
  assert.deepEqual(d.shares.filter(s=>s.expense_id===id(11)).map(s=>[s.user_id,s.amount]).sort(),[[A,50000],[B,50000]]);
});

test('deleting hides an expense from balances but keeps it in history',async()=>{
  await as(A);const before=await net(gid);
  await as(C);await assert.rejects(()=>call('wallet_delete_expense',[gid,id(13),3]),/Only the person who added/);
  await as(B);await assert.rejects(()=>call('wallet_delete_expense',[gid,id(13),2]),/changed this expense/);
  await call('wallet_delete_expense',[gid,id(13),3]);await call('wallet_delete_expense',[gid,id(13),3]);
  const d=await group(gid);assert.ok(!d.expenses.some(e=>e.id===id(13)));assert.ok(!d.shares.some(s=>s.expense_id===id(13)));
  assert.equal(d.activity[0].kind,'expense_deleted');assert.equal(d.activity[0].details.description,'Snacks and water');
  await as(A);const after=await net(gid);assert.notDeepEqual(after,before);
  await db.exec('reset role');assert.equal((await db.query('select count(*)::int n from wallet_private.expenses where id=$1 and deleted_at is not null',[id(13)])).rows[0].n,1);
});

test('an earlier expense can include everyone when its creator or an admin chooses',async()=>{
  await as(C);await assert.rejects(()=>call('wallet_share_with_everyone',[gid,id(11)]),/Only the expense creator|Only the person who added/);
  await as(A);await call('wallet_share_with_everyone',[gid,id(11)]);await call('wallet_share_with_everyone',[gid,id(11)]);
  const d=await group(gid);const shares=d.shares.filter(s=>s.expense_id===id(11)).map(s=>s.amount);
  assert.equal(shares.length,3);assert.equal(shares.reduce((a,b)=>a+b,0),100000);
  assert.equal(d.activity.filter(a=>a.kind==='expense_shared_with_everyone').length,1);
});

test('history records every kind of change',async()=>{
  await as(A);const kinds=new Set((await group(gid)).activity.map(a=>a.kind));
  for(const kind of ['member_joined','expense_added','expense_edited','expense_deleted','expense_shared_with_everyone','repayment_recorded','repayment_confirmed','repayment_declined','repayment_cancelled'])assert.ok(kinds.has(kind),kind);
});

test('helpers and tables stay closed to app roles',async()=>{
  await as(A);
  await assert.rejects(()=>db.query("select wallet_private.log_activity($1,$2,'x',null,'{}')",[gid,A]),/permission denied/);
  await assert.rejects(()=>db.query('select wallet_private.split_expense($1,array[$2]::uuid[])',[id(11),A]),/permission denied/);
  await assert.rejects(()=>db.query('select * from wallet_private.activity'),/permission denied/);
  await as(D);await assert.rejects(()=>group(gid),/access/);
  await assert.rejects(()=>call('wallet_update_expense',[gid,id(11),1,'X',100,A,'2026-12-01']),/access/);
  await db.exec('reset role;set role anon');
  for(const q of ["select public.wallet_respond_settlement($1,$2,'confirm')","select public.wallet_delete_expense($1,$2,1)"])
    await assert.rejects(()=>db.query(q,[gid,id(11)]),/permission denied/);
  await db.exec('reset role');
  const wrappers=(await db.query("select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname like 'wallet_%' and prosecdef")).rows[0].n;
  assert.equal(wrappers,1,'only the revoked legacy wallet_add_expense stays SECURITY DEFINER');
});
