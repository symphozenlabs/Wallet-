// Serves the exported web app (dist/) like Vercel does: same headers, routes fall back to index.html.
import {createServer} from 'node:http';
import {readFile,stat} from 'node:fs/promises';
import {extname,join,normalize} from 'node:path';

const root=new URL('../../dist/',import.meta.url).pathname;
const config=JSON.parse(await readFile(new URL('../../vercel.json',import.meta.url),'utf8'));
const pageHeaders=config.headers.find(h=>h.source==='/(.*)').headers;
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.gif':'image/gif','.ico':'image/x-icon','.svg':'image/svg+xml','.ttf':'font/ttf'};
const port=Number(process.env.PORT||4173);

createServer(async(req,res)=>{
  for(const {key,value} of pageHeaders)res.setHeader(key,value);
  const path=normalize(decodeURIComponent(new URL(req.url,'http://x').pathname)).replace(/^(\.\.[/\\])+/,'');
  let file=join(root,path);
  try{if(!(await stat(file)).isFile())throw new Error();}catch{file=join(root,'index.html');}
  try{res.setHeader('Content-Type',types[extname(file)]||'application/octet-stream');res.end(await readFile(file));}
  catch{res.statusCode=500;res.end('Server error');}
}).listen(port,()=>console.log(`Serving dist on http://localhost:${port}`));
