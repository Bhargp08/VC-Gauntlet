import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { normalizeName } from './lib/normalize.ts';
import { classify, detectChapter, extractItems, ingestCompanies, ingestGrouped, newCounts, parseFormIndex, SecClient, SecThrottleError, searchBankruptcies, secBackoffMs, loadCompany, main } from './ingest_edgar_public.ts';
import type { CompanyEvidence, Filing } from './ingest_edgar_public.ts';
const f = (form: string, date: string, extra: Partial<Filing> = {}): Filing => ({ cik: '1', form, date, accession: form+date, url: 'https://example.test/'+form+date, ...extra });
const bankruptcy = (chapter: 7 | 11, date = '2023-01-01') => f('8-K', date, { chapter, items:['1.03'] });
const evidence = (events: Filing[], history = events, extra: Partial<CompanyEvidence> = {}): CompanyEvidence => ({ cik:'1', name:'Example Inc.', sic:'1234', events, history, fetchedAt:'2023-04-01T00:00:00.000Z', ...extra });
function database(): DatabaseSync { const db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('../schema.sql', import.meta.url),'utf8')); return db; }
const snapshot = (db: DatabaseSync) => ['companies','external_ids','provenance'].map(t => db.prepare('SELECT * FROM '+t+' ORDER BY 1,2').all());
function seed(db: DatabaseSync, id: string, year: number | null = null, status = 'unknown', source = 'kaggle', scale = 'startup'): void { db.prepare('INSERT INTO companies(id,name,name_normalized,founded_year,status,status_source,company_scale,source_dataset) VALUES (?,?,?,?,?,?,?,?)').run(id,'Example','example',year,status,source,scale,source); }

test('shared normalization handles punctuation, whitespace, and repeated legal suffixes', () => {
  for (const name of [' EXAMPLE, Inc. ', 'Example L.L.C.', 'Example Corporation Ltd', 'Example L.P.']) assert.equal(normalizeName(name),'example');
  assert.equal(normalizeName('A & B, Incorporated'),'a b');
});
test('chapter detection strips markup and Chapter 7 wins', () => {
  assert.equal(detectChapter('Chapter&nbsp;<b>11</b> later converted to CHAPTER 7'),7);
  assert.equal(detectChapter('chapter <b>11</b>'),11);
  assert.equal(detectChapter('Chapter 13'),undefined);
  assert.deepEqual(extractItems('<b>Item</b> 2.01 Item 5.01 Item 2.01'),['2.01','5.01']);
});
test('Chapter 7 closes immediately; Chapter 11 requires later deregistration without later reports', () => {
  assert.equal(classify(evidence([bankruptcy(7)])).status,'closed');
  assert.equal(classify(evidence([bankruptcy(11)])).reason,'chapter_11_not_closed');
  for (const form of ['15','15-12B','25','25-NSE']) {
    const h = [bankruptcy(11),f(form,'2023-02-01')];
    assert.equal(classify(evidence([h[0]],h)).status,'closed');
    for (const report of ['10-K','10-Q','10-K/A']) assert.equal(classify(evidence([h[0]],[...h,f(report,'2023-03-01')])).status,undefined);
  }
});
test('delisting acquisition, continued reporting, unclassified, bankruptcy and SPAC rules', () => {
  const d = f('25-NSE','2023-03-01');
  assert.equal(classify(evidence([d],[d,f('8-K','2023-02-15',{items:['2.01']})])).status,'acquired');
  assert.equal(classify(evidence([d],[d,f('8-K','2023-06-01',{items:['5.01']})])).status,undefined);
  assert.equal(classify(evidence([d],[d,f('10-Q','2023-04-01')])).reason,'still_filing');
  assert.equal(classify(evidence([d])).reason,'unclassified');
  assert.equal(classify(evidence([d],[bankruptcy(11),d])).status,'closed');
  assert.equal(classify(evidence([d],[bankruptcy(11),d,f('10-Q','2023-04-01')])).reason,'still_filing');
  assert.equal(classify(evidence([bankruptcy(7)],undefined,{sic:'6770'})).reason,'SPAC');
});
test('latest dated bankruptcy or acquisition evidence wins', () => {
  const b = bankruptcy(7), d = f('25','2023-03-01'), a = f('8-K','2023-03-03',{items:['2.01']});
  assert.equal(classify(evidence([b,d],[b,d,a])).status,'acquired');
  const later = bankruptcy(7,'2023-04-01');
  assert.equal(classify(evidence([b,d,later],[b,d,a,later])).status,'closed');
});
test('new UUID row, per-field provenance, foreign keys and exact rerun equality', () => {
  const db = database(), e = evidence([bankruptcy(7)],[f('S-1','1996-02-01'),bankruptcy(7)]);
  assert.equal(ingestCompanies(db,[e]).created,1);
  const row = db.prepare('SELECT * FROM companies').get()!;
  assert.match(row.id as string,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(row.founded_year,1996); assert.equal(row.company_scale,'public'); assert.equal(row.source_dataset,'sec_edgar_public');
  assert.equal(db.prepare('SELECT count(*) n FROM provenance').get()!.n,9);
  const before = snapshot(db);
  assert.equal(ingestCompanies(db,[{...e,fetchedAt:'2026-10-12T00:00:00.000Z'}]).updated,0);
  assert.deepEqual(snapshot(db),before);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.close();
});
test('public CIK, then Form D CIK, then unique name; founding year never used for matching', () => {
  for (const source of ['sec_edgar_public','sec_edgar_formd','name']) {
    const db = database(); seed(db,'existing',1990);
    if (source !== 'name') db.prepare('INSERT INTO external_ids VALUES (?,?,?)').run('existing',source,'0000000001');
    const counts = ingestCompanies(db,[evidence([bankruptcy(7)])]);
    assert.equal(counts.created,0); assert.equal(counts.matched[source === 'name' ? 'name' : source === 'sec_edgar_public' ? 'external_id' : 'formd_cik'],1);
    assert.equal(db.prepare('SELECT founded_year FROM companies').get()!.founded_year,1990);
    db.close();
  }
});
test('ambiguous name writes nothing and logs candidates', () => {
  const db = database(); seed(db,'a',2000); seed(db,'b',2001);
  const before = snapshot(db), logs: string[] = [];
  const counts = ingestCompanies(db,[evidence([bankruptcy(7)])],newCounts(),line=>logs.push(line));
  assert.equal(counts.ambiguous,1); assert.deepEqual(snapshot(db),before); assert.deepEqual(JSON.parse(logs[0]).candidates,['a','b']); db.close();
});
test('preserve terminal status, source, non-startup scale and unrelated fields', () => {
  for (const status of ['closed','acquired']) {
    const db = database(); seed(db,'a',1990,status,'yc','enterprise');
    db.prepare('UPDATE companies SET country=?, total_funding_usd=?, dissolved_year=?').run('US',123,2020);
    const counts = ingestCompanies(db,[evidence([bankruptcy(7)])],newCounts(),()=>{});
    const row = db.prepare('SELECT * FROM companies').get()!;
    assert.equal(counts.conflicts,1); assert.equal(row.status,status); assert.equal(row.status_source,'yc'); assert.equal(row.status_checked_at,null); assert.equal(row.source_dataset,'yc'); assert.equal(row.company_scale,'enterprise'); assert.equal(row.total_funding_usd,123); assert.equal(row.country,'US'); assert.equal(row.dissolved_year,2020); db.close();
  }
});
test('source-owned status can change with evidence and preserves rerun timestamp', () => {
  const db=database(); seed(db,'a',null,'acquired','sec_edgar_public');
  assert.equal(ingestCompanies(db,[evidence([bankruptcy(7)])]).updated,1);
  assert.equal(db.prepare('SELECT status FROM companies').get()!.status,'closed');
  const before = snapshot(db); ingestCompanies(db,[evidence([bankruptcy(7)])]); assert.deepEqual(snapshot(db),before); db.close();
});
test('year fill skips unique-name/year and dissolution constraint collisions', () => {
  for (const collision of ['unique','dissolution']) {
    const db=database(); seed(db,'a');
    db.prepare('INSERT INTO external_ids VALUES (?,?,?)').run('a','sec_edgar_formd','1');
    if (collision==='unique') seed(db,'b',2023); else db.exec("UPDATE companies SET dissolved_year=2000 WHERE id='a'");
    const counts=ingestCompanies(db,[evidence([bankruptcy(7)])],newCounts(),()=>{});
    assert.equal(counts.yearCollisions,1); assert.equal(db.prepare("SELECT founded_year FROM companies WHERE id='a'").get()!.founded_year,null); db.close();
  }
});
test('transaction rolls back every company when a later write fails', () => {
  const db=database(); db.exec("CREATE TRIGGER reject BEFORE INSERT ON companies WHEN NEW.name='Reject' BEGIN SELECT RAISE(ABORT,'rejected'); END");
  assert.throws(()=>ingestCompanies(db,[evidence([bankruptcy(7)]), evidence([bankruptcy(7)],undefined,{cik:'2',name:'Reject'})]),/rejected/);
  assert.deepEqual(db.prepare('SELECT * FROM companies').all(),[]); db.close();
});
test('quarter index parser accepts only 25 and 25-NSE', () => {
  const data='25-NSE   Example Inc.  0000000001  2023-01-01  edgar/data/1/0000000001-23-000001.txt\n25 Example 2 2023-01-02 edgar/data/2/0000000002-23-000002.txt\n25/A Example 3 2023-01-03 edgar/data/3/a.txt';
  const parsed = parseFormIndex(data); assert.equal(parsed.length,2); assert.equal(parsed[0].cik,'1');
});
test('search pagination, document filtering, accession dedup and date-window cap splitting', async () => {
  const urls: string[]=[];
  const hit = (id:string,type='8-K',items=['1.03']) => ({_id:'acc:'+id,_source:{ciks:['0000000001'],adsh:'acc',file_date:'2023-01-01',file_type:type,items}});
  const client = { async get(url:string) { urls.push(url); const p=new URL(url).searchParams; const capped=p.get('startdt')!==p.get('enddt'); return {text:JSON.stringify({hits:{total:{value:capped ? 10000 : 101,relation:capped ? 'gte' : 'eq'},hits: p.get('from')==='0' ? [hit('primary.htm'),hit('ex.htm','EX-99.1'),hit('other.htm','8-K',['7.01'])] : [hit('duplicate.htm')]}}),fetchedAt:''}; } } as SecClient;
  const result=await searchBankruptcies(client,'2023-01-01','2023-01-02'); assert.equal(result.length,2);
  assert.equal(urls.length,5); assert.ok(urls.some(u=>new URL(u).searchParams.get('from')==='100'));
});
test('submission history pages, primary-document fallback, later-report checks and as-of', async () => {
  const b = bankruptcy(11), d=f('25','2023-02-01');
  const columns={filingDate:['2023-01-01','2023-02-01','2023-03-01'],form:['8-K','25','10-Q'],accessionNumber:[b.accession,d.accession,'report']};
  const urls: string[]=[];
  const client={async get(url:string) { urls.push(url); let text:string;
    if(url.includes('search-index')) text=JSON.stringify({hits:{total:{value:0,relation:'eq'},hits:[]}});
    else if(url.includes('CIK')) text=JSON.stringify({name:'Example',sic:'1234',filings:{recent:columns,files:[{name:'old.json'}]}});
    else if(url.endsWith('old.json')) text=JSON.stringify({filingDate:['1995-01-01'],form:['S-1'],accessionNumber:['old']});
    else text='Item 1.03 Chapter 11';
    return {text,fetchedAt:'2023-04-01T00:00:00.000Z'};
  }} as SecClient;
  const e=await loadCompany(client,'1',[b,d],'2023-03-31'); assert.equal(e.history.length,4); assert.equal(classify(e).status,undefined);
  const earlier=await loadCompany(client,'1',[b,d],'2023-02-28'); assert.equal(classify(earlier).status,'closed');
  assert.ok(urls.some(u=>u.includes('old.json')));
});
test('SEC client requires user agent, sends it, caches and throttles requests', async () => {
  assert.throws(()=>new SecClient(''),/SEC_USER_AGENT/);
  const cache=await mkdtemp(tmpdir()+'/edgar-'), original=globalThis.fetch;
  const times:number[]=[];
  globalThis.fetch=async (_url,options)=> { assert.equal((options!.headers as Record<string,string>)['User-Agent'],'Test contact test@example.com'); times.push(Date.now()); return new Response('data'); };
  try { const client=new SecClient('Test contact test@example.com',cache); const first=await client.get('https://www.sec.gov/a'); await client.get('https://www.sec.gov/b'); assert.deepEqual(await client.get('https://www.sec.gov/a'),{...first,url:'https://www.sec.gov/a'}); assert.equal(times.length,2); assert.ok(times[1]-times[0]>=140); }
  finally { globalThis.fetch=original; await rm(cache,{recursive:true,force:true}); }
});
test('SEC retries only after failure with bounded backoff', async () => {
  const cache=await mkdtemp(tmpdir()+'/edgar-'), original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=> { calls++; return new Response('body',{status:calls===1 ? 503 : 200}); };
  try { await new SecClient('Test test@example.com',cache).get('https://www.sec.gov/retry'); assert.equal(calls,2); }
  finally { globalThis.fetch=original; await rm(cache,{recursive:true,force:true}); }
});
test('5xx backoff is exponential and capped, and a 5xx is never cached', async () => {
  assert.equal(secBackoffMs(0), 1000); assert.equal(secBackoffMs(4), 16000); assert.equal(secBackoffMs(10), 60000);
  const cache=await mkdtemp(tmpdir()+'/edgar-'), original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=> { calls++; return new Response(calls===1 ? 'down' : 'ok',{status:calls===1 ? 500 : 200}); };
  try {
    const client=new SecClient('Test test@example.com',cache);
    assert.equal((await client.get('https://www.sec.gov/flaky')).text,'ok');
    assert.equal(calls,2);
    assert.equal((await client.get('https://www.sec.gov/flaky')).text,'ok');
    assert.equal(calls,2);
    const saved=readdirSync(cache).filter(name=>name.endsWith('.json')).map(name=>readFileSync(join(cache,name),'utf8')).join('\n');
    assert.equal(saved.includes('down'), false); assert.equal(saved.includes('"text":"ok"'), true);
  } finally { globalThis.fetch=original; await rm(cache,{recursive:true,force:true}); }
});
test('429 and 403 stop immediately without a retry or a cache file', async () => {
  const cache=await mkdtemp(tmpdir()+'/edgar-'), original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=> { calls++; return new Response('no',{status:calls===1 ? 429 : 403}); };
  try {
    const client=new SecClient('Test test@example.com',cache);
    await assert.rejects(client.get('https://www.sec.gov/limited'), SecThrottleError);
    await assert.rejects(client.get('https://www.sec.gov/forbidden'), SecThrottleError);
    assert.equal(calls,2); assert.equal(readdirSync(cache).length,0);
  } finally { globalThis.fetch=original; await rm(cache,{recursive:true,force:true}); }
});
test('a 5xx that survives client retries splits the search date window', async () => {
  const seen:string[]=[];
  const client={ async get(url:string) {
    const params=new URL(url).searchParams; const range=`${params.get('startdt')}:${params.get('enddt')}`;
    seen.push(range);
    if (range==='2023-01-01:2023-01-03') throw new Error(`SEC HTTP 500: ${url}`);
    return {text:JSON.stringify({hits:{total:{value:1,relation:'eq'},hits:[{_id:'acc:primary.htm',_source:{ciks:['0000000001'],adsh:'acc-'+range,file_date:'2023-01-01',file_type:'8-K',items:['1.03']}}]}}),fetchedAt:''};
  }} as SecClient;
  const result=await searchBankruptcies(client,'2023-01-01','2023-01-03');
  assert.equal(result.length,2);
  assert.deepEqual(seen.slice(1), ['2023-01-01:2023-01-02','2023-01-03:2023-01-03']);
});
test('main fails before network or database access without SEC_USER_AGENT', async()=> {
  const saved=process.env.SEC_USER_AGENT; delete process.env.SEC_USER_AGENT;
  try { await assert.rejects(main([]),/SEC_USER_AGENT/); } finally { if(saved!==undefined) process.env.SEC_USER_AGENT=saved; }
});

test('one company is committed before a later HTTP 500, and resume skips the completed CIK', async () => {
  const db = database();
  const cache = mkdtempSync(join(tmpdir(), 'edgar-progress-'));
  const counts = newCounts();
  const load = async (cik: string) => {
    if (cik === '2') throw new Error('SEC HTTP 500: https://efts.sec.gov/LATEST/search-index?ciks=0000000002');
    return evidence([bankruptcy(7)], undefined, { cik, name: `Example ${cik}` });
  };
  try {
    await ingestGrouped(db, [['1', [bankruptcy(7)]], ['2', [bankruptcy(7)]]], load, cache, counts, () => {});
    assert.equal(counts.fetchFailures, 1); assert.equal(counts.created, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 1);
    const second: string[] = [];
    const again = newCounts();
    await ingestGrouped(db, [['1', [bankruptcy(7)]], ['2', [bankruptcy(7)]]], async cik => {
      second.push(cik); return evidence([bankruptcy(7)], undefined, { cik, name: `Example ${cik}` });
    }, cache, again, () => {});
    assert.deepEqual(second, ['2']); assert.equal(again.fetchFailures, 0); assert.equal(again.created, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get()!.n, 2);
    await assert.rejects(ingestGrouped(db, [['3', [bankruptcy(7)]]], async () => { throw new Error('schema exploded'); }, cache, newCounts(), () => {}), /schema exploded/);
  } finally { db.close(); rmSync(cache, { recursive: true, force: true }); }
});

test('CLI through a symlinked directory runs instead of exiting silently', () => {
  const pipeline = fileURLToPath(new URL('../', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'edgar-link-'));
  const alias = join(root, 'linked');
  symlinkSync(pipeline, alias, 'dir');
  const env = { ...process.env };
  delete env.SEC_USER_AGENT;
  delete env.WIKIDATA_USER_AGENT;
  try {
    // Explicit directory alias reproduces macOS /tmp -> /private/tmp on Linux too.
    for (const directory of [alias, pipeline]) {
      const cli = spawnSync(process.execPath, [join(directory, 'scripts/ingest_edgar_public.ts')], { cwd: root, env, encoding: 'utf8' });
      assert.equal(cli.status, 1, cli.stderr);
      assert.match(cli.stderr, /SEC_USER_AGENT is required \(organization and contact email\)/);
      assert.equal(cli.stdout.trim(), '', cli.stdout);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('live 2023 Q1 discovery and three-company ingestion sample', {skip: !process.env.EDGAR_LIVE_QUARTER}, async () => {
  const client = new SecClient(process.env.SEC_USER_AGENT ?? '');
  const bankruptcies = await searchBankruptcies(client,'2023-01-01','2023-03-31');
  const dels = parseFormIndex((await client.get('https://www.sec.gov/Archives/edgar/full-index/2023/QTR1/form.idx')).text);
  assert.ok(bankruptcies.length > 0); assert.ok(dels.some(f=>f.form==='25')); assert.ok(dels.some(f=>f.form==='25-NSE'));
  const sample: CompanyEvidence[] = [];
  for (const cik of ['878726','1884697','1404123']) {
    const events = [...bankruptcies,...dels].filter(f=>f.cik===cik);
    assert.ok(events.length > 0);
    sample.push(await loadCompany(client,cik,events,'2026-10-12'));
  }
  const db=database();
  try {
    const counts=ingestCompanies(db,sample); assert.equal(counts.created,3); assert.equal(counts.classified.acquired,1);
    const before=snapshot(db); ingestCompanies(db,sample); assert.deepEqual(snapshot(db),before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
    console.log(JSON.stringify({quarter:'2023Q1',discovery:{bankruptcy:bankruptcies.length,form25:dels.filter(f=>f.form==='25').length,form25NSE:dels.filter(f=>f.form==='25-NSE').length},sample:sample.map(e=>({cik:e.cik,name:e.name,classification:classify(e)})),rerun:'unchanged'}));
  } finally { db.close(); }
});
