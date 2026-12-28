-- Read-only production queue check. Counts are mutually exclusive for the current request.
select
  count(*) as inventory,
  count(*) filter (where not i.refresh_requested and j.status='complete') as completed,
  count(*) filter (where i.refresh_requested and
    (j.inventory_id is null or j.requested_at is distinct from i.refresh_requested_at
    or (j.status='pending' and (j.next_attempt_at is null or j.next_attempt_at<=now()))
    or (j.status='running' and (j.lease_until is null or j.lease_until<=now())))) as ready,
  count(*) filter (where i.refresh_requested and j.requested_at=i.refresh_requested_at
    and j.status='running' and j.lease_until>now()) as researching,
  count(*) filter (where i.refresh_requested and j.requested_at=i.refresh_requested_at
    and j.status='pending' and j.next_attempt_at>now()) as waiting_retry,
  min(j.next_attempt_at) filter (where i.refresh_requested and j.requested_at=i.refresh_requested_at
    and j.status='pending' and j.next_attempt_at>now()) as next_retry,
  count(*) filter (where i.refresh_requested and j.requested_at=i.refresh_requested_at
    and j.status='needs_review') as review,
  count(*) filter (where i.refresh_requested and j.requested_at=i.refresh_requested_at
    and j.status='complete') as stale_completions,
  count(*) filter (where not i.refresh_requested and i.market_sources->0->>'fallbackEstimate'='true') as provisional_within_completed
from public.inventory_items i left join public.price_refresh_jobs j
  on i.id=j.inventory_id and i.owner_id=j.owner_id;
