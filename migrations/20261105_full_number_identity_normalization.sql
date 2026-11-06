-- ==============================================================================
-- MARTFLOW AI / LEADSY AI — FULL-NUMBER IDENTITY NORMALIZATION MIGRATION
-- Replaces suffix-based phone matching with validated, tenant-scoped full-number
-- identities. Normalizes legacy 10-digit numbers to full 12-digit E.164 (91XXXXXXXXXX)
-- with collision-safe deduplication.
-- ==============================================================================

BEGIN;

-- 1. Normalize leads.buyer_phone
UPDATE public.leads
SET buyer_phone = '91' || buyer_phone
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$';

-- 2. Normalize conversations.buyer_phone
UPDATE public.conversations
SET buyer_phone = '91' || buyer_phone
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$';

-- 3. Normalize manual_takeovers.buyer_phone (Collision-safe)
DELETE FROM public.manual_takeovers m1
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$'
  AND EXISTS (
    SELECT 1 FROM public.manual_takeovers m2
    WHERE m2.org_id = m1.org_id AND m2.buyer_phone = ('91' || m1.buyer_phone)
  );

UPDATE public.manual_takeovers
SET buyer_phone = '91' || buyer_phone
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$';

-- 4. Normalize alert_dedup.buyer_phone (Collision-safe)
DELETE FROM public.alert_dedup a1
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$'
  AND EXISTS (
    SELECT 1 FROM public.alert_dedup a2
    WHERE a2.org_id = a1.org_id AND a2.kind = a1.kind AND a2.buyer_phone = ('91' || a1.buyer_phone)
  );

UPDATE public.alert_dedup
SET buyer_phone = '91' || buyer_phone
WHERE length(buyer_phone) = 10 AND buyer_phone ~ '^[6-9][0-9]{9}$';

COMMIT;

