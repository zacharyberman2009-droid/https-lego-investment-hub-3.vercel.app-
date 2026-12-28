CREATE OR REPLACE FUNCTION public.require_four_sources_before_dequeue()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF old.refresh_requested IS TRUE AND new.refresh_requested IS FALSE THEN
    -- Only the authenticated service worker's atomic, leased completion may use
    -- the weighted policy in place of the legacy manual four-domain requirement.
    IF current_user IN ('service_role','postgres') AND auth.uid() IS NULL
       AND current_setting('brickalpha.queue_action',true)='complete'
       AND current_setting('brickalpha.price_action',true)='research'
       AND EXISTS (SELECT 1 FROM public.price_refresh_jobs j
                   WHERE j.inventory_id=old.id AND j.owner_id=old.owner_id
                     AND j.status='running' AND j.lease_token IS NOT NULL
                     AND j.requested_at IS NOT DISTINCT FROM old.refresh_requested_at)
    THEN
      IF new.market_sources->0->>'fallbackEstimate' = 'true' THEN
        IF new.market IS DISTINCT FROM public.brickalpha_fallback_quote(new.market_sources,new.condition,new.set_number) THEN
          RAISE EXCEPTION 'Provisional quote mismatch';
        END IF;
      ELSIF new.market IS DISTINCT FROM public.brickalpha_weighted_quote(new.market_sources,new.condition,new.set_number) THEN
        RAISE EXCEPTION 'Market price does not match saved weighted pricing policy';
      END IF;
    ELSIF NOT public.has_four_viable_market_sources(new.market_sources) THEN
      RAISE EXCEPTION 'At least 4 distinct viable market-source domains with URLs are required before clearing refresh_requested';
    END IF;
  END IF;
  RETURN new;
END;
$function$
;