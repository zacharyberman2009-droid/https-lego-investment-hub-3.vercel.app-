// Run with Node 24. Exercise the real batch processor with in-memory network and database substitutes.
import {stripTypeScriptTypes} from 'node:module';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const publicMarket=read('public-market.ts');
const fallback=publicMarket.slice(publicMarket.indexOf('export function chooseFallback'));
const processor=read('queue-processor.ts').replace(/^import .*$/gm,'');
const code=stripTypeScriptTypes(fallback+'\n'+processor).replace(/export /g,'');
const jobs=Array.from({length:8},(_,n)=>({id:String(n),setNumber:String(10283+n),condition:'New/Sealed',currentMarket:100,version:'v'+n,leaseToken:'lease'+n,requestedAt:'time'}));
let completed=[],failed=[],calls=[],parallel=0,peak=0;
const research=async item=>{
  parallel++;peak=Math.max(peak,parallel);
  await new Promise(resolve=>setTimeout(resolve,2));parallel--;
  if(item.id==='2')throw Error('HTTP 429');
  if(item.id==='3')throw Error('Incomplete set requires manual review');
  const s={value:item.id==='4'?250:101,condition:item.condition,setNumber:item.setNumber,policyBucket:'brickeconomy'};
  if(['1','4'].includes(item.id))return {sources:[{...s,fallbackEstimate:true}]};
  return {sources:[s,{...s,policyBucket:'bricklink_sold'}]};
};
const run=new Function('researchMarket',code+'\nreturn runResearchBatch;')(research);
const db={rpc:async(name,p)=>{
  if(name==='claim_price_refresh'){
    assert.equal(p.p_limit,2);assert.equal(p.p_retry,false);
    return {data:{items:jobs.splice(0,2)}};
  }
  if(name==='brickalpha_weighted_quote'||name==='brickalpha_fallback_quote'){
    calls.push(name);
    if(p.p_set==='10288'&&name==='brickalpha_weighted_quote')return {error:{message:'Primary sources disagree; manual review required'}};
    return {data:p.p_sources[0].value};
  }
  if(name==='brick_alpha_queue'){
    const v=p.p_payload;
    assert.equal(v.version,'v'+v.id);assert.equal(v.leaseToken,'lease'+v.id);
    completed.push(v.id);return {data:{market:v.market}};
  }
  if(name==='brickalpha_finish_attempt'){
    failed.push([p.p_id,p.p_transient]);return {data:{recorded:true}};
  }
  throw Error(name);
}};
for(let i=0;i<4;i++)assert.equal((await run(db,'owner',false,2)).attempted,2);
assert.deepEqual(await run(db,'owner',false,2),{attempted:0,processed:0});
assert.equal(peak,2);
assert.deepEqual(completed.sort(),['0','1','6','7']);
assert.deepEqual(failed.sort(),[['2',true],['3',false],['4',false],['5',false]]);
assert.equal(calls.filter(c=>c==='brickalpha_fallback_quote').length,2);
console.log('Eight queued entries processed once. Rate limit, incomplete, large change and disagreement handled independently.');
