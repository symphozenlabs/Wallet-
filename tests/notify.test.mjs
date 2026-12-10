import test from 'node:test';
import assert from 'node:assert/strict';
import handlerModule from '../api/notify.js';
const handler=handlerModule.default||handlerModule;
const gid='1eb2b14e-56b5-4419-8680-cd480399b8f7',sid='2eb2b14e-56b5-4419-8680-cd480399b8f7',recipient='3eb2b14e-56b5-4419-8680-cd480399b8f7';
const ENV={EXPO_PUBLIC_SUPABASE_URL:'https://wallet.example.supabase.co',EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',SUPABASE_SERVICE_ROLE_KEY:'sb_secret_test',RESEND_API_KEY:'re_test',APP_BASE_URL:'https://wallet.example.app'};

function response(){return {statusCode:200,headers:{},body:null,setHeader(n,v){this.headers[n]=v;},status(c){this.statusCode=c;return this;},json(b){this.body=b;return this;},end(){return this;}};}
function setup(t,{claim,env=ENV}={}){
  const saved={};for(const k of Object.keys(ENV))saved[k]=process.env[k];
  for(const k of Object.keys(ENV))delete process.env[k];Object.assign(process.env,env);
  const oldFetch=globalThis.fetch;const calls=[];
  globalThis.fetch=async(input,init={})=>{const url=String(input);calls.push({url,init});
    if(url.endsWith('/auth/v1/user'))return Response.json({id:'sender',email:'s@example.com',email_confirmed_at:'2026-12-01T00:00:00Z'});
    if(url.endsWith('/rest/v1/rpc/wallet_claim_notification'))return Response.json(claim??null);
    if(url.includes(`/auth/v1/admin/users/${recipient}`))return Response.json({id:recipient,email:'recipient@example.com',email_confirmed_at:'2026-12-01T00:00:00Z'});
    if(url==='https://api.resend.com/emails')return Response.json({id:'email'});
    throw new Error(`Unexpected request to ${url}`);};
  t.after(()=>{globalThis.fetch=oldFetch;for(const [k,v] of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  return calls;
}
const post=async body=>{const res=response();await handler({method:'POST',headers:{authorization:'Bearer user-token'},body},res);return res;};

test('without server settings nothing is sent',async(t)=>{
  const calls=setup(t,{env:{...ENV,SUPABASE_SERVICE_ROLE_KEY:''}});
  assert.equal((await post({gid,sid})).statusCode,204);assert.equal(calls.length,0);
});

test('bad input and missing sign-in are refused',async(t)=>{
  setup(t);
  assert.equal((await post({gid:'x',sid})).statusCode,400);
  const res=response();await handler({method:'POST',headers:{},body:{gid,sid}},res);assert.equal(res.statusCode,401);
  const get=response();await handler({method:'GET',headers:{}},get);assert.equal(get.statusCode,405);
});

test('nothing is sent when the database has nothing to claim or the recipient opted out',async(t)=>{
  let calls=setup(t,{claim:null});assert.equal((await post({gid,sid})).statusCode,204);
  assert.ok(!calls.some(c=>c.url.includes('/admin/')||c.url.includes('resend')));
});

test('opted-out recipients get no email',async(t)=>{
  const calls=setup(t,{claim:{recipient,wants_email:false,sender_name:'Bala',group_name:'Trip',currency:'INR',amount:6500}});
  assert.equal((await post({gid,sid})).statusCode,204);assert.ok(!calls.some(c=>c.url.includes('resend')));
});

test('the recipient is emailed with escaped names, the amount, and a link to the group',async(t)=>{
  const calls=setup(t,{claim:{recipient,wants_email:true,sender_name:'Bala <script>',group_name:'Goa & co',currency:'INR',amount:650000}});
  const res=await post({gid,sid});assert.equal(res.statusCode,202);
  const admin=calls.find(c=>c.url.includes('/admin/users/'));assert.match(String(admin.init.headers?.Authorization||admin.init.headers?.get?.('Authorization')),/sb_secret_test/);
  const email=JSON.parse(calls.find(c=>c.url==='https://api.resend.com/emails').init.body);
  assert.deepEqual(email.to,['recipient@example.com']);assert.equal(email.subject,'Did you receive a repayment?');
  assert.match(email.html,/Bala &lt;script&gt;/);assert.match(email.html,/Goa &amp; co/);assert.match(email.html,/₹6,500\.00/);
  assert.match(email.text,new RegExp(`https://wallet\\.example\\.app/group/${gid}`));
});
