-- BrickAlpha provisional estimates, restricted to the background worker.
create or replace function public.brickalpha_fallback_quote(p_sources jsonb,p_condition text,p_set text)
returns numeric language plpgsql stable set search_path='' as $fallback$
declare s jsonb; b text; h text; v numeric; checked timestamptz;
begin
 if current_user not in ('service_role','postgres') then raise exception 'Worker required'; end if;
 if p_condition not in ('New/Sealed','Used Complete') or jsonb_typeof(p_sources) is distinct from 'array' or jsonb_array_length(p_sources)<>1 then raise exception 'One matching source required'; end if;
 s:=p_sources->0; b:=s->>'policyBucket'; h:=public.market_source_domain(s->>'url');
 if s->>'fallbackEstimate' is distinct from 'true' or s->>'condition' is distinct from p_condition or regexp_replace(coalesce(s->>'setNumber',''),'-1$','') is distinct from regexp_replace(btrim(p_set),'-1$','') or jsonb_typeof(s->'value') is distinct from 'number' then raise exception 'Invalid fallback evidence'; end if;
 checked:=(s->>'fetchedAt')::timestamptz;
 if checked is null or checked<now()-interval '24 hours' or checked>now()+interval '5 minutes' then raise exception 'Fresh source required'; end if;
 v:=(s->>'value')::numeric;
 if v<=0 or v>100000 or v='NaN'::numeric then raise exception 'Invalid source value'; end if;
 if not coalesce(
  (b='bricklink_sold' and h in ('bricklink.com','brickmargin.com','brickem.io') and s->>'kind'='sold' and p_condition='New/Sealed' and s->>'observedCondition'=p_condition) or
  (b='used_benchmark' and h in ('brickmargin.com','brickem.io') and p_condition='Used Complete' and s->>'observedCondition'='Used' and s->>'kind' in ('sold','estimate')) or
  (b='sealed_benchmark' and h='brickem.io' and p_condition='New/Sealed' and s->>'observedCondition'=p_condition and s->>'kind'='estimate') or
  (b='brickeconomy' and h='brickeconomy.com' and p_condition='New/Sealed' and s->>'observedCondition'=p_condition and s->>'kind'='estimate') or
  (b='ebay_all_channels' and h in ('pricecharting.com','ebay.com') and s->>'kind'='sold' and s->>'observedCondition'=p_condition and jsonb_typeof(s->'comps')='array' and jsonb_array_length(s->'comps')>=3),false) then raise exception 'Unsupported fallback source'; end if;
 return round(v,2);
end $fallback$;
revoke all on function public.brickalpha_fallback_quote(jsonb,text,text) from public,anon,authenticated;
grant execute on function public.brickalpha_fallback_quote(jsonb,text,text) to service_role;
CREATE OR REPLACE FUNCTION public.brick_alpha_queue(p_action text DEFAULT 'status'::text, p_payload jsonb DEFAULT '{}'::jsonb, p_owner_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare v_owner uuid:=public.brickalpha_require_owner(p_owner_id); v_item public.inventory_items%rowtype; v_job public.price_refresh_jobs%rowtype; v_market numeric; v_sources jsonb; v_source jsonb; v_now timestamptz:=clock_timestamp(); v_previous text:=coalesce(current_setting('brickalpha.queue_action',true),''); v_items jsonb:='[]'; v_attempts jsonb; v_total bigint; v_queued bigint; v_ready bigint; v_running bigint; v_review bigint; v_waiting bigint;
begin
 if p_payload is null or jsonb_typeof(p_payload)<>'object' then raise exception 'Payload must be an object'; end if;
 if p_action is null or p_action not in ('status','next','run','queue-all','queue-and-run','complete') then raise exception 'Unsupported queue action'; end if;
 if p_action in ('queue-all','queue-and-run') then perform public.brickalpha_request_refresh(null,v_owner); end if;
 if p_action='complete' then
   select * into v_item from public.inventory_items where id=p_payload->>'id' and owner_id=v_owner for update;
   if not found then raise exception 'Queued item not found'; end if;
   if not v_item.refresh_requested or p_payload->>'version' is distinct from md5(to_jsonb(v_item)::text) then raise exception using errcode='P0001',message='Item changed or request was replaced. Reload before saving research.'; end if;
   select * into v_job from public.price_refresh_jobs where inventory_id=v_item.id and owner_id=v_owner for update;
   if p_payload?'leaseToken' then
     if v_job.status is distinct from 'running' or v_job.lease_token::text is distinct from p_payload->>'leaseToken' or v_job.requested_at is distinct from v_item.refresh_requested_at then raise exception using errcode='P0001',message='Research lease was replaced'; end if;
   elsif v_job.status='running' and v_job.lease_until>v_now then raise exception using errcode='P0001',message='Another worker is researching this request'; end if;
   if p_payload->>'condition' is distinct from v_item.condition or jsonb_typeof(p_payload->'market') is distinct from 'number' then raise exception 'Exact condition and numeric market value required'; end if;
   v_market:=round((p_payload->>'market')::numeric,2);
   if v_market<=0 or v_market>100000 or v_market='NaN'::numeric then raise exception 'Invalid market value; prior price preserved'; end if;
   if v_item.market>0 and (v_market>v_item.market*4 or v_market<v_item.market*.25) then raise exception 'Suspicious price movement; manual review required'; end if;
   v_sources:=p_payload->'sources';
   if jsonb_typeof(v_sources) is distinct from 'array' then raise exception 'Supporting sources required'; end if;
   if jsonb_array_length(v_sources)>50 or jsonb_array_length(v_sources)<1 then raise exception 'Supporting pricing sources required'; end if;
   if exists(select 1 from jsonb_array_elements(v_sources) s where s->>'fallbackEstimate'='true') then
     if current_user not in ('service_role','postgres') or not (p_payload?'leaseToken') or jsonb_array_length(v_sources)<>1 then raise exception 'Fallback estimates require the background worker'; end if;
   elsif jsonb_array_length(v_sources)<2 then raise exception 'Supporting pricing sources required'; end if;
   for v_source in select value from jsonb_array_elements(v_sources) loop
     if jsonb_typeof(v_source)<>'object' or nullif(btrim(v_source->>'source'),'') is null or coalesce(v_source->>'url','')!~'^https://[a-zA-Z0-9.-]+/' or v_source->>'condition' is distinct from v_item.condition then raise exception 'Each source requires its name, HTTPS URL and matching condition'; end if;
     if v_source->>'url'~*'^https://([^/]*\.)?(amazon\.[^/]+|stockx\.com)(/|$)' or concat_ws(' ',v_source->>'kind',v_source->>'source')~*'part[ _-]*out' then raise exception 'Excluded valuation source'; end if;
   end loop;
   if p_payload?'leaseToken' then
     if v_sources->0->>'fallbackEstimate'='true' then
       if v_market is distinct from public.brickalpha_fallback_quote(v_sources,v_item.condition,v_item.set_number) then raise exception 'Fallback quote mismatch'; end if;
     elsif v_market is distinct from public.brickalpha_weighted_quote(v_sources,v_item.condition,v_item.set_number) then raise exception 'Market price does not match saved weighted pricing policy'; end if;
   elsif not public.has_four_viable_market_sources(v_sources) then raise exception 'Four distinct viable source domains required for manual research'; end if;
   if coalesce(v_sources->0->>'fallbackEstimate','false')<>'true' and not exists(select 1 from jsonb_array_elements(v_sources) s where s->>'kind'='sold') then raise exception 'Completed-sale evidence is required; estimates alone cannot complete a refresh'; end if;
   insert into public.price_history(inventory_id,owner_id,price_date,market) values(v_item.id,v_owner,(v_now at time zone 'UTC')::date,v_market)
   on conflict(inventory_id,price_date) do update set market=excluded.market where public.price_history.owner_id=excluded.owner_id;
   if not found then raise exception 'History ownership mismatch'; end if;
   perform set_config('brickalpha.price_action','research',true);
   perform set_config('brickalpha.queue_action','complete',true);
   update public.inventory_items set market=v_market,market_sources=v_sources,last_updated=v_now,refresh_requested=false where id=v_item.id and owner_id=v_owner;
   perform set_config('brickalpha.queue_action',v_previous,true);
   perform set_config('brickalpha.price_action','',true);
   insert into public.price_refresh_jobs(inventory_id,owner_id,requested_at,status,attempted_at,result,updated_at)
   values(v_item.id,v_owner,v_item.refresh_requested_at,'complete',v_now,p_payload-'version'-'leaseToken',v_now)
   on conflict(inventory_id) do update set requested_at=excluded.requested_at,status='complete',attempted_at=v_now,lease_until=null,lease_token=null,next_attempt_at=null,error=null,result=excluded.result,updated_at=v_now;
   return jsonb_build_object('ok',true,'processed',1,'id',v_item.id,'market',v_market);
 end if;
 select count(*),count(*) filter(where i.refresh_requested),
 count(*) filter(where i.refresh_requested and (j.inventory_id is null or j.requested_at is distinct from i.refresh_requested_at or j.status='pending' and (j.next_attempt_at is null or j.next_attempt_at<=v_now) or j.status='running' and (j.lease_until is null or j.lease_until<=v_now))),
 count(*) filter(where i.refresh_requested and j.requested_at is not distinct from i.refresh_requested_at and j.status='running' and j.lease_until>v_now),
 count(*) filter(where i.refresh_requested and j.requested_at is not distinct from i.refresh_requested_at and j.status='needs_review'),
 count(*) filter(where i.refresh_requested and j.requested_at is not distinct from i.refresh_requested_at and j.status='pending' and j.next_attempt_at>v_now)
 into v_total,v_queued,v_ready,v_running,v_review,v_waiting from public.inventory_items i left join public.price_refresh_jobs j on j.inventory_id=i.id and j.owner_id=i.owner_id where i.owner_id=v_owner;
 select coalesce(jsonb_agg(jsonb_build_object('inventory_id',i.id,'setNumber',i.set_number,'name',i.name,'status',j.status,'error',j.error,'nextAttemptAt',j.next_attempt_at)),'[]') into v_attempts from public.inventory_items i join public.price_refresh_jobs j on j.inventory_id=i.id and j.owner_id=i.owner_id and j.requested_at is not distinct from i.refresh_requested_at where i.owner_id=v_owner and i.refresh_requested;
 if p_action in ('next','run','queue-and-run') then
   select coalesce(jsonb_agg(x.item order by x.sort_number,x.set_number,x.condition,x.id),'[]') into v_items from (
     select jsonb_build_object('id',i.id,'setNumber',i.set_number,'name',i.name,'condition',i.condition,'currentMarket',i.market,'lastUpdated',i.last_updated,'requestedAt',i.refresh_requested_at,'version',md5(to_jsonb(i)::text)) item,
       case when split_part(btrim(i.set_number),'-',1)~'^[0-9]{1,12}$' then split_part(btrim(i.set_number),'-',1)::bigint else 9999999999999 end sort_number,i.set_number,i.condition,i.id
     from public.inventory_items i where i.owner_id=v_owner and i.refresh_requested order by sort_number,i.set_number,i.condition,i.id limit least(500,greatest(1,coalesce((p_payload->>'limit')::int,100)))
   ) x;
 end if;
 return jsonb_build_object('ok',true,'total',v_total,'queued',v_queued,'ready',v_ready,'running',v_running,'needsReview',v_review,'waitingRetry',v_waiting,'processed',0,'passFinished',v_ready=0,'items',v_items,'attempts',v_attempts);
end $function$
;
