// Phase 4: currencies, profiles and UPI IDs, receipt storage rules, and repayment notifications.
// Supabase Storage is represented by minimal storage.buckets and storage.objects tables with RLS on,
// so the receipt policies run the way Storage runs them: as the signed-in user.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const migration=name=>readFile(new URL(`../supabase/migrations/${name}`,import.meta.url),'utf8');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [A,B,C,D]=[id(1),id(2),id(3),id(4)];

const db=new PGlite();
await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}');create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
create schema storage;grant usage on schema storage to authenticated;
create table storage.buckets(id text primary key,name text not null,public boolean default false,file_size_limit bigint,allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text references storage.buckets(id),name text not null,owner uuid default auth.uid(),created_at timestamptz default now(),unique(bucket_id,name));
alter table storage.objects enable row level security;grant select,insert,delete on storage.objects to authenticated;`);
for(const [user,email,name] of [[A,'a@example.com','Asha'],[B,'b@example.com','Bala'],[C,'c@example.com','Chitra'],[D,'d@example.com','Dev']])
  await db.query(`insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),jsonb_build_object('display_name',$3::text))`,[user,email,name]);
for(const file of ['001_wallet.sql','002_everyone_splits.sql','20261004000100_security_hardening.sql','20261210000100_phase1_trustworthy_money.sql','20261210000200_phase2_splits_and_membership.sql','20261210000300_phase3_invitation_limits.sql'])await db.exec(await migration(file));
const phase4=await migration('20261210000400_phase4_currencies_upi_receipts.sql');
await db.exec(phase4);await db.exec(phase4);

async function as(user){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);await db.exec('set role authenticated');}
async function call(fn,args){const params=args.map((_,i)=>`$${i+1}`).join(',');return Object.values((await db.query(`select public.${fn}(${params}) as r`,args)).rows[0])[0];}
async function join(gid,user,email){const me=(await db.query("select current_setting('request.jwt.claim.sub',true) as s")).rows[0].s;await as(A);await call('wallet_invite',[gid,email]);await as(user);const dash=await call('wallet_dashboard',[]);await call('wallet_accept_invite',[dash.invitations.find(i=>true).id]);}
const save=(gid,eid,total,payer,splits)=>call('wallet_save_expense',[gid,eid,null,'Dinner',total,payer,'2026-12-10',JSON.stringify(splits)]);
const upload=path=>db.query("insert into storage.objects(bucket_id,name) values('receipts',$1)",[path]);
const visible=async path=>(await db.query("select count(*)::int n from storage.objects where bucket_id='receipts' and name=$1",[path])).rows[0].n;

let gid;

test('reports version 6 and creates the private receipts bucket',async()=>{
  await as(A);assert.equal(await call('wallet_setup_version',[]),6);
  await db.exec('reset role');const bucket=(await db.query("select * from storage.buckets where id='receipts'")).rows[0];
  assert.equal(bucket.public,false);assert.equal(Number(bucket.file_size_limit),5242880);assert.ok(bucket.allowed_mime_types.includes('application/pdf'));
});

test('groups are created in a chosen currency; the old call still creates rupee groups',async()=>{
  await as(A);
  gid=await call('wallet_create_group',['Goa trip','usd']);
  assert.equal((await call('wallet_group',[gid])).group.currency,'USD');
  await assert.rejects(()=>call('wallet_create_group',['Bad','XYZ']),/supported currency/);
  const legacy=await db.query("select public.wallet_create_group('Rent'::text) as r");
  assert.equal((await call('wallet_group',[legacy.rows[0].r])).group.currency,'INR');
});

test('admins can change the currency only before money is recorded',async()=>{
  await join(gid,B,'b@example.com');
  await as(B);await assert.rejects(()=>call('wallet_set_group_currency',[gid,'INR']),/access/);
  await as(A);await call('wallet_set_group_currency',[gid,'inr']);
  assert.equal((await call('wallet_group',[gid])).group.currency,'INR');
  assert.equal((await call('wallet_group',[gid])).activity[0].kind,'currency_changed');
  await save(gid,id(10),10000,A,[{user_id:A,amount:5000},{user_id:B,amount:5000}]);
  await assert.rejects(()=>call('wallet_set_group_currency',[gid,'EUR']),/before any expenses/);
});

test('profiles: UPI IDs are validated and shown only to current group members',async()=>{
  await as(B);assert.deepEqual(await call('wallet_profile',[]),{upi_id:null,notify_email:true});
  await assert.rejects(()=>call('wallet_update_profile',['not a upi id',true]),/UPI ID like name@bank/);
  await assert.rejects(()=>call('wallet_update_profile',['bala@ok bank',true]),/UPI ID/);
  await call('wallet_update_profile',[' bala.k@okaxis ',true]);
  assert.deepEqual(await call('wallet_profile',[]),{upi_id:'bala.k@okaxis',notify_email:true});
  await as(A);const members=(await call('wallet_group',[gid])).members;
  assert.equal(members.find(m=>m.user_id===B).upi_id,'bala.k@okaxis');assert.equal(members.find(m=>m.user_id===A).upi_id,null);
  await as(D);await assert.rejects(()=>call('wallet_group',[gid]),/access/);
  await as(B);await call('wallet_update_profile',['',true]);assert.equal((await call('wallet_profile',[])).upi_id,null);
  await call('wallet_update_profile',['bala.k@okaxis',true]);
});

test('receipts: creator or admin uploads, members read, outsiders see nothing',async()=>{
  const path=`${gid}/${id(10)}/r1.jpg`;
  await as(B);await assert.rejects(()=>upload(path),/row-level security/,'a member who did not add the expense cannot upload');
  await as(A);await upload(path);
  for(const bad of [`${gid}/${id(10)}`,`${gid}/${id(99)}/x.jpg`,`${id(77)}/${id(10)}/x.jpg`,`${gid}/${id(10)}/a/b.jpg`,'../x.jpg'])
    await assert.rejects(()=>upload(bad),/row-level security/,bad);
  await as(B);assert.equal(await visible(path),1);
  await as(D);assert.equal(await visible(path),0);
  await as(B);await assert.rejects(()=>call('wallet_set_receipt',[gid,id(10),path,'image/jpeg']),/Only the person who added/);
  await as(A);
  await assert.rejects(()=>call('wallet_set_receipt',[gid,id(10),`${gid}/${id(10)}/missing.jpg`,'image/jpeg']),/did not finish/);
  await assert.rejects(()=>call('wallet_set_receipt',[gid,id(10),path,'text/html']),/does not belong/);
  await call('wallet_set_receipt',[gid,id(10),path,'image/jpeg']);await call('wallet_set_receipt',[gid,id(10),path,'image/jpeg']);
  let d=await call('wallet_group',[gid]);const e=d.expenses.find(x=>x.id===id(10));
  assert.equal(e.receipt_path,path);assert.equal(e.receipt_type,'image/jpeg');assert.equal(d.activity[0].kind,'receipt_added');
  await upload(`${gid}/${id(10)}/r2.pdf`);await call('wallet_set_receipt',[gid,id(10),`${gid}/${id(10)}/r2.pdf`,'application/pdf']);
  await call('wallet_set_receipt',[gid,id(10),null,null]);
  d=await call('wallet_group',[gid]);assert.equal(d.expenses.find(x=>x.id===id(10)).receipt_path,null);
  assert.deepEqual(d.activity.slice(0,2).map(a=>a.kind),['receipt_removed','receipt_replaced']);
  await as(B);await assert.rejects(()=>db.query("delete from storage.objects where name=$1 returning id",[path]).then(r=>{if(!r.rows.length)throw new Error('row-level security: nothing deleted');}),/row-level security/);
  await as(A);assert.equal((await db.query("delete from storage.objects where name=$1 returning id",[path])).rows.length,1);
});

test('receipts of deleted expenses stay readable but cannot be added to',async()=>{
  await as(A);await save(gid,id(11),2000,A,[{user_id:A,amount:2000}]);
  await upload(`${gid}/${id(11)}/a.png`);await call('wallet_delete_expense',[gid,id(11),1]);
  await assert.rejects(()=>upload(`${gid}/${id(11)}/b.png`),/row-level security/);
  await as(B);assert.equal(await visible(`${gid}/${id(11)}/a.png`),1);
});

test('former members lose access to receipts',async()=>{
  await as(A);await save(gid,id(12),1000,A,[{user_id:A,amount:1000}]);await upload(`${gid}/${id(12)}/c.png`);
  await join(gid,C,'c@example.com');await as(C);assert.equal(await visible(`${gid}/${id(12)}/c.png`),1);
  await call('wallet_remove_member',[gid,C]);assert.equal(await visible(`${gid}/${id(12)}/c.png`),0);
});

test('a pending repayment can be claimed for one notification by the person who recorded it',async()=>{
  await as(B);await call('wallet_settle',[gid,id(20),B,A,5000]);
  await as(A);assert.equal(await call('wallet_claim_notification',[gid,id(20)]),null,'the recipient cannot claim it');
  await as(B);const claim=await call('wallet_claim_notification',[gid,id(20)]);
  assert.deepEqual(claim,{recipient:A,wants_email:true,sender_name:'Bala',group_name:'Goa trip',currency:'INR',amount:5000});
  assert.equal(await call('wallet_claim_notification',[gid,id(20)]),null,'only once');
  await as(A);await call('wallet_settle',[gid,id(21),B,A,100]);
  await as(B);assert.equal(await call('wallet_claim_notification',[gid,id(21)]),null,'already confirmed, nothing to ask');
  await as(A);await call('wallet_update_profile',[null,false]);
  await as(B);await call('wallet_settle',[gid,id(22),B,A,200]);
  assert.equal((await call('wallet_claim_notification',[gid,id(22)])).wants_email,false);
  await as(D);await assert.rejects(()=>call('wallet_claim_notification',[gid,id(22)]),/access/);
});

test('new functions and tables stay closed to anonymous users and direct access',async()=>{
  await as(A);await assert.rejects(()=>db.query('select * from wallet_private.profiles'),/permission denied/);
  await db.exec('reset role;set role anon');
  for(const q of ['select public.wallet_profile()',"select public.wallet_update_profile('a@b',true)"])await assert.rejects(()=>db.query(q),/permission denied/);
  await db.exec('reset role');
  const definers=(await db.query("select count(*)::int n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname like 'wallet_%' and prosecdef")).rows[0].n;
  assert.equal(definers,1,'only the revoked legacy wallet_add_expense stays SECURITY DEFINER');
});
