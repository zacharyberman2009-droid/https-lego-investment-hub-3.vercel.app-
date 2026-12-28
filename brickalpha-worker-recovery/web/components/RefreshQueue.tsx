"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {usePathname} from "next/navigation";
import {supabase} from "@/lib/supabase";

type State={total:number;queued:number;ready:number;running:number;waitingRetry:number;needsReview:number;attempts?:{inventory_id:string;setNumber?:string;status:string;error?:string;nextAttemptAt?:string}[]};
export function DashboardProgress(){
  const path=usePathname();
  return path==="/"?<RefreshQueue dashboard/>:null;
}
export default function RefreshQueue({onProgress,dashboard=false}:{onProgress?:()=>void;dashboard?:boolean}){
  const [state,setState]=useState<State|null>(null);
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  const onChange=useRef(onProgress);
  onChange.current=onProgress;
  const refresh=useRef<()=>void>(()=>{});
  useEffect(()=>{
    let active=true,inFlight=false,again=false,last="",timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      if(!active)return;
      if(inFlight){again=true;return;}
      clearTimeout(timer);
      inFlight=true;
      let delay=5000;
      try{
        const {data,error}=await supabase.rpc("brick_alpha_queue",{p_action:"status"});
        if(error||!data?.ok)throw Error("Queue status unavailable. Retrying automatically.");
        if(!active)return;
        const s:State=data;
        const signature=[s.total,s.queued,s.needsReview,s.waitingRetry].join("/");
        setState(s);setError("");
        if(last!==signature){
          last=signature;
          if(dashboard)window.dispatchEvent(new Event("inventory-change"));
          else onChange.current?.();
        }
        delay=s.ready+s.running>0?3000:s.waitingRetry>0?10000:20000;
      }catch(e){
        if(active)setError("Status update delayed. Reconnecting automatically.");
      }finally{
        inFlight=false;
        if(active){timer=setTimeout(poll,again?0:delay);again=false;}
      }
    };
    const resume=()=>{if(document.visibilityState==="visible")void poll();};
    refresh.current=()=>void poll();
    void poll();
    window.addEventListener("focus",resume);
    document.addEventListener("visibilitychange",resume);
    if(!dashboard)window.addEventListener("inventory-change",resume);
    return ()=>{active=false;clearTimeout(timer);window.removeEventListener("focus",resume);document.removeEventListener("visibilitychange",resume);window.removeEventListener("inventory-change",resume);};
  },[dashboard]);
  const start=useCallback(async(retry:boolean)=>{
    setBusy(true);
    try{
      const {data}=await supabase.auth.getSession();
      if(!data.session)throw Error("Sign in to access your collection.");
      const r=await fetch("/api/update",{method:"POST",headers:{Authorization:"Bearer "+data.session.access_token,"Content-Type":"application/json"},body:JSON.stringify({action:"run",retry}),cache:"no-store",signal:AbortSignal.timeout(25000)});
      if(!r.ok||!(await r.json()).ok)throw Error("Could not submit this request. Check the queue and try again.");
      refresh.current();
    }catch(e){setError(e instanceof Error?e.message:"Could not submit this request.");}finally{setBusy(false);}
  },[]);
  if(!state)return <p role="status">{error||"Checking price research…"}</p>;
  if(dashboard&&!state.queued&&!error)return null;
  const outstanding=state.ready+state.running;
  const waiting=state.waitingRetry;
  const review=state.needsReview;
  const next=state.attempts?.filter(a=>a.status==="pending"&&a.nextAttemptAt).map(a=>Date.parse(a.nextAttemptAt!)).filter(t=>t>Date.now()).sort((a,b)=>a-b)[0];
  const heading=outstanding?"Research in progress":waiting?"Waiting for automatic retries":review?"Research finished with items to review":"Queue clear";
  return <section className="card" style={{margin:"16px 0"}} aria-label="Price refresh queue">
    <div className="section-title"><h2>{heading}</h2><span className="pill">{outstanding} active or ready</span></div>
    <p role="status" aria-live="polite">{state.queued} open requests · {waiting} awaiting retry · {review} need review</p>
    {outstanding>0&&<p className="muted">Research runs on the server. You can switch pages or close this tab.</p>}
    {next!==undefined&&<p className="muted">Next retry scheduled for {new Date(next).toLocaleTimeString()}.</p>}
    {error&&<p role="alert">{error}</p>}
    {!dashboard&&<div className="actions">
      <button className="btn accent" disabled={busy||!outstanding} onClick={()=>void start(false)}>Search queued sets</button>
      {review>0&&<button className="btn secondary" disabled={busy} onClick={()=>void start(true)}>Retry entries needing review</button>}
    </div>}
    {!dashboard&&review>0&&<details><summary>{review} entries need review</summary><ul>{state.attempts?.filter(a=>a.status==="needs_review").map(a=><li key={a.inventory_id}>#{a.setNumber||a.inventory_id} · {a.error}</li>)}</ul></details>}
  </section>;
}
