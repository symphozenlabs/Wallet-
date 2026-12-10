import test from 'node:test';
import assert from 'node:assert/strict';
import handlerModule from '../api/errors.js';
const handler=handlerModule.default||handlerModule;const {scrub}=handlerModule;

function response(){return {statusCode:200,headers:{},body:null,setHeader(n,v){this.headers[n]=v;},status(c){this.statusCode=c;return this;},json(b){this.body=b;return this;},end(){return this;}};}

test('scrubbing removes emails, tokens, keys, and URL queries and fragments',()=>{
  const out=scrub('Failed for nages@example.com at https://wallet-v1.vercel.app/reset-password#access_token=eyJhbGci.eyJzdWIi.sig&type=recovery with sb_secret_abcdefgh123 and re_live_12345678 ?refresh_token=xyz',1000);
  for(const leak of ['nages@example.com','eyJhbGci','access_token','sb_secret_abcdefgh123','re_live_12345678','refresh_token=xyz'])assert.ok(!out.includes(leak),leak);
  assert.match(out,/https:\/\/wallet-v1\.vercel\.app\/reset-password/);
  assert.equal(scrub('x'.repeat(50),10).length,10);
});

test('error reports are logged scrubbed and only by POST',async(t)=>{
  const logged=[];const original=console.error;console.error=line=>logged.push(line);t.after(()=>{console.error=original;});
  const get=response();await handler({method:'GET',headers:{}},get);assert.equal(get.statusCode,405);
  const bad=response();await handler({method:'POST',headers:{},body:{}},bad);assert.equal(bad.statusCode,400);
  const ok=response();await handler({method:'POST',headers:{'x-forwarded-for':'203.0.113.9'},body:JSON.stringify({message:'Boom for a@b.co',stack:'at x',path:'/group/1?x=1',kind:'render'})},ok);
  assert.equal(ok.statusCode,204);
  const entry=JSON.parse(logged[0]);assert.equal(entry.message,'Boom for [email]');assert.equal(entry.path,'/group/1');assert.equal(entry.kind,'render');
  assert.ok(!logged[0].includes('203.0.113.9'),'the IP address is not logged');
});

test('error reports are rate limited per sender',async(t)=>{
  const original=console.error;console.error=()=>{};t.after(()=>{console.error=original;});
  const codes=[];for(let i=0;i<35;i++){const r=response();await handler({method:'POST',headers:{'x-forwarded-for':'198.51.100.7'},body:{message:'x'}},r);codes.push(r.statusCode);}
  assert.equal(codes.filter(c=>c===204).length,30);assert.equal(codes.at(-1),429);
});
