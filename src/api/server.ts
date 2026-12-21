import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { SqliteTrialRepository } from '../storage/sqlite.js';

export interface ApiOptions { database: string; port: number; apiKeyFile: string; adminPassword?: string; }
const sessions = new Set<string>();
const dashboard = `<!doctype html><meta charset=utf-8><title>Unified Trial MCP Dashboard</title><style>body{font:16px system-ui;max-width:1000px;margin:40px auto;padding:0 20px}input,button{padding:10px;margin:4px}#app{display:none}.card{border:1px solid #ddd;border-radius:10px;padding:16px;margin:12px 0}</style><h1>Unified Trial MCP</h1><section id=login><input id=p type=password placeholder='Admin password'><button onclick=login()>Sign in</button><p id=msg></p></section><section id=app><h2>Trial database</h2><div id=stats></div><input id=q placeholder='Search'><button onclick=load()>Search</button><div id=rows></div></section><script>let token='';async function login(){let r=await fetch('/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:p.value})});let j=await r.json();if(j.token){token=j.token;document.querySelector('#login').style.display='none';document.querySelector('#app').style.display='block';load()}else msg.textContent='Login failed'}async function load(){let r=await fetch('/v1/trials?q='+encodeURIComponent(q.value||''),{headers:{authorization:'Bearer '+token}});let j=await r.json();stats.textContent=(j.records||[]).length+' records';rows.innerHTML=(j.records||[]).map(x=>'<div class=card><b>'+((x.publicTitle||x.title||x.recordId).replaceAll('<','&lt;'))+'</b><br>'+x.recordId+'</div>').join('')}</script>`;
async function authorized(req: IncomingMessage, file: string): Promise<boolean> {
  try { const keys = JSON.parse(await fs.readFile(file, 'utf8')) as Array<{hash:string; revoked?: boolean}>; const supplied = req.headers.authorization?.replace(/^Bearer\s+/i,''); return Boolean(supplied && keys.some(k => !k.revoked && crypto.createHash('sha256').update(supplied).digest('hex') === k.hash)); } catch { return false; }
}
function json(res: ServerResponse, status: number, value: unknown): void { res.writeHead(status, {'content-type':'application/json; charset=utf-8'}); res.end(JSON.stringify(value)); }
export async function serveHttpApi(options: ApiOptions): Promise<void> {
  const repo = new SqliteTrialRepository(options.database);
  const server = createServer(async (req,res) => {
    if (req.url === '/health') return json(res,200,{ok:true,service:'unified-trial-mcp'});
    if (req.method === 'GET' && req.url === '/admin') { res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); res.end(dashboard); return; }
    if (req.method === 'POST' && req.url === '/admin/login') { let body=''; for await (const chunk of req) body += chunk; let supplied=''; try { supplied=JSON.parse(body).password ?? ''; } catch {} if (options.adminPassword && supplied === options.adminPassword) { const token=crypto.randomBytes(24).toString('hex'); sessions.add(token); return json(res,200,{token}); } return json(res,401,{error:'invalid credentials'}); }
    if (req.headers.authorization?.startsWith('Bearer ') && sessions.has(req.headers.authorization.slice(7))) { /* dashboard session */ } else if (!(await authorized(req, options.apiKeyFile))) return json(res,401,{error:'API key required'});
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/v1/trials') return json(res,200,{records:repo.search(url.searchParams.get('q') ?? '', Number(url.searchParams.get('limit') ?? 50))});
    if (req.method === 'GET' && url.pathname === '/v1/stats') return json(res,200,{total:repo.count(),bySource:repo.sourceCounts()});
    if (req.method === 'GET' && url.pathname === '/v1/sync/runs') return json(res,200,{runs:repo.syncRuns(Number(url.searchParams.get('limit') ?? 20))});
    if (req.method === 'GET' && url.pathname.startsWith('/v1/trials/')) { const record=repo.get(decodeURIComponent(url.pathname.slice('/v1/trials/'.length))); return record ? json(res,200,record) : json(res,404,{error:'not found'}); }
    return json(res,404,{error:'not found'});
  });
  await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(options.port,()=>{process.stdout.write(`REST API listening on http://127.0.0.1:${options.port}\\n`); resolve();}); });
}
