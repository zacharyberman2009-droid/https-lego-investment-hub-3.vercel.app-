import {stripTypeScriptTypes} from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
let handler,claims=0,wakes=0,finished=0;
const db={from:()=>({select:()=>({eq:async()=>({data:[{owner_id:'test'}]})})}),rpc:async name=>{
 if(name==='brickalpha_worker_authorize')return {data:true};
 if(name==='brickalpha_worker_record')finished++;
 else if(name==='brickalpha_wake_worker')wakes++;
 else throw Error(name);
 return {};
}};
const code=stripTypeScriptTypes(fs.readFileSync(new URL('index.ts',import.meta.url),'utf8').replace(/^import .*$/gm,''));
new Function('Deno','createClient','runResearchBatch',code)({env:{get:()=>''},serve:x=>handler=x},()=>db,async(_,owner,retry,limit)=>{claims++;assert.equal(limit,4);assert.equal(retry,false);return {attempted:4,processed:4}});
const run=async(body,auth=true)=>handler(new Request('https://worker.test',{method:'POST',headers:auth?{'x-brickalpha-worker-secret':'a'.repeat(64)}:{},body:JSON.stringify(body)}));
assert.equal((await run({},false)).status,401);
await run({dryRun:true});assert.equal(claims,0);
assert.deepEqual(await (await run({})).json(),{ok:true,attempted:4,processed:4});
assert.deepEqual([claims,finished,wakes],[1,1,1]);
console.log('Worker authentication, dry run, bounded claim, completion and continuation passed');