import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { researchMarket, chooseFallback, type ResearchItem } from "./public-market.ts";

export async function runResearchBatch(db:SupabaseClient,owner:string,retry=false,limit=2){
  const {data:claim,error:claimError}=await db.rpc("claim_price_refresh",{p_limit:limit,p_retry:retry,p_owner_id:owner});
  if(claimError)throw new Error(claimError.message);
  const processItem=async (item:ResearchItem)=>{
    try{
      const result=await researchMarket(item);
      let sources=result.sources;
      const quote=async()=>await db.rpc(sources[0]?.fallbackEstimate===true?"brickalpha_fallback_quote":"brickalpha_weighted_quote",{p_sources:sources,p_condition:item.condition,p_set:item.setNumber});
      let {data:market,error:policyError}=await quote();
      if(policyError && /evidence unavailable|Insufficient matching sales/.test(policyError.message) && sources[0]?.fallbackEstimate!==true){
        const fallback=chooseFallback(sources,item.setNumber.replace(/-1$/,""),item.condition);
        if(fallback){sources=[fallback];({data:market,error:policyError}=await quote());}
      }
      if(policyError){
        const evidence=result.sources.filter(s=>s.policyBucket && Number.isFinite(s.value)).map(s=>`${s.policyBucket}=${s.value}`).join(", ");
        throw new Error(`${policyError.message}${evidence ? ` (${evidence})` : ""}`);
      }
      if(typeof market!=="number"||!Number.isFinite(market)||market<=0)throw new Error("Pricing policy could not calculate a valid market price");
      if(sources[0]?.fallbackEstimate===true && item.currentMarket>0 && (market/item.currentMarket<0.60 || market/item.currentMarket>1.60))throw new Error("Large estimate change requires review");
      const {data,error}=await db.rpc("brick_alpha_queue",{p_action:"complete",p_owner_id:owner,p_payload:{id:item.id,version:item.version,condition:item.condition,market:market,sources,leaseToken:item.leaseToken}});
      if(error)throw new Error(error.message);
      return {id:item.id,setNumber:item.setNumber,status:"complete",market:data.market};
    }catch(e){
      const message=e instanceof Error?e.message:"Research failed";
      const {data,error}=await db.rpc("brickalpha_finish_attempt",{p_id:item.id,p_requested_at:item.requestedAt,p_lease_token:item.leaseToken,p_error:message,p_transient:/HTTP (403|408|429|5\d\d)|timeout|timed out|network|fetch failed|source unavailable|aborted/i.test(message),p_owner_id:owner});
      if(error)throw new Error(`Could not save research status: ${error.message}`);
      return {id:item.id,setNumber:item.setNumber,status:data.recorded?"deferred":"superseded",error:message};
    }
  };
  const items=claim.items as ResearchItem[];
  const outcomes=[];
  for(let i=0;i<items.length;i+=4){
    outcomes.push(...await Promise.all(items.slice(i,i+4).map(processItem)));
  }
  // wake_worker checks current eligibility atomically. Avoid downloading the entire queue after every batch.
  return {attempted:outcomes.length,processed:outcomes.filter(x=>x.status==="complete").length};
}
