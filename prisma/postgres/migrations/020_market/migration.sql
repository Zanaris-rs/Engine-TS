-- 020_market: a board where players find buyers and sellers.
--
-- The owner asked on 2027-01-01 for a market on zanaris.rs: somewhere a
-- player who wants to buy or sell something finds someone on the other side.
-- The trade itself still happens in the game, through the trade window. The
-- site only says who wants what, at what price, and whether they are in the
-- game now.
--
-- ## A listing
--
-- One row of market_offer: a side (0 selling, 1 buying), an item (an object
-- id, a bank note already folded to its item by the website, which also
-- checks the item can be traded), a quantity and a price each in coins
-- (1..2147483647), and a note of 0..80 characters with no control
-- characters and none of the invisible ones that reorder or hide text (bidi
-- overrides and isolates, zero-width spaces and joiners).
--
-- - **One per item per side.** (account_id, item, side) is unique. Posting
--   again for the same item and side updates the listing and bumps it; it
--   keeps posted_at.
-- - **Seven days.** A listing is live while bumped_at is within seven days.
--   Bumping, editing and posting again reset bumped_at. posted_at never
--   changes, and the public list's "newest" is posted_at, so bumping cannot
--   keep an offer at the top.
-- - **Twenty live listings** an account. An update to one of them, or a
--   renewal while under the limit, still works.
-- - **Taking one down** hides it at once and marks it withdrawn_at; it is
--   not deleted. Posting the same item and side again brings the row back
--   with its posted_at, as renewing does, so taking down and posting again
--   cannot put an offer back at the top either. A withdrawn row is deleted
--   on the same clock as an expired one.
-- - **Expired** listings are hidden from everyone but their owner, who can
--   renew them for thirty days after they expire. Then they are deleted.
-- - **Staff removal** is a soft hide: staff_removed_at, staff_removed_by and
--   staff_reason. The owner sees it with the reason for seven days, during
--   which it holds the item-and-side slot and cannot be deleted, bumped or
--   edited. It does not count toward the twenty. Then it is deleted.
-- - Nothing runs on a schedule: every post deletes what has outlived its
--   time, and every read filters by time, so a row past its time is never
--   shown even before it is deleted.
--
-- ## Who may write
--
-- A banned account may not write, and its listings are hidden. A mute stops
-- words, not trading, as the Adventurer Log's rule does (016 to 018): a muted
-- account may post with an empty note, change quantity or price, bump, renew
-- and take down. A write that would set a non-empty note different from the
-- one stored is refused with 'muted'. Notes already posted stay public.
--
-- Nothing the game server reads or writes changes, so there is no fleet
-- deploy. The `website` role goes from one hundred and eight functions to one
-- hundred and fifteen.

CREATE TABLE IF NOT EXISTS "market_offer" (
    "id" BIGSERIAL NOT NULL,
    "account_id" INTEGER NOT NULL,
    "side" SMALLINT NOT NULL,
    "item" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "posted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "bumped_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "staff_removed_at" TIMESTAMPTZ(3),
    "staff_removed_by" TEXT,
    "staff_reason" TEXT,
    "withdrawn_at" TIMESTAMPTZ(3),

    CONSTRAINT "market_offer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "market_offer_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE CASCADE,
    CONSTRAINT "market_offer_side_check" CHECK ("side" IN (0, 1)),
    CONSTRAINT "market_offer_item_check" CHECK ("item" BETWEEN 0 AND 65535),
    CONSTRAINT "market_offer_quantity_check" CHECK ("quantity" >= 1),
    CONSTRAINT "market_offer_price_check" CHECK ("price" >= 1),
    CONSTRAINT "market_offer_note_check" CHECK (length("note") <= 80)
);

CREATE UNIQUE INDEX IF NOT EXISTS "market_offer_account_id_item_side_key" ON "market_offer"("account_id", "item", "side");
CREATE INDEX IF NOT EXISTS "market_offer_item_side_price_idx" ON "market_offer"("item", "side", "price");
CREATE INDEX IF NOT EXISTS "market_offer_posted_at_idx" ON "market_offer"("posted_at");
CREATE INDEX IF NOT EXISTS "market_offer_bumped_at_idx" ON "market_offer"("bumped_at");

-- ---------------------------------------------------------------------------
-- helpers (not granted)
-- ---------------------------------------------------------------------------

-- Who is writing: 'ok' with their id and whether they are muted, or
-- 'not_found' | 'banned'.
CREATE OR REPLACE FUNCTION accounts.market_author(p_username text, OUT result text, OUT account_id int, OUT muted boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_banned_until timestamptz;
    v_muted_until timestamptz;
BEGIN
    SELECT a.id, a.banned_until, a.muted_until INTO account_id, v_banned_until, v_muted_until
      FROM public.account a
     WHERE a.username = p_username;

    muted := v_muted_until IS NOT NULL AND v_muted_until > now();
    IF account_id IS NULL THEN
        result := 'not_found';
    ELSIF v_banned_until IS NOT NULL AND v_banned_until > now() THEN
        result := 'banned';
    ELSE
        result := 'ok';
    END IF;
END;
$$;

-- The note as stored, or NULL when it is not one: trimmed, 0..80 characters,
-- no control characters, and none of the format characters that reorder or
-- hide what is shown beside it.
CREATE OR REPLACE FUNCTION accounts.market_clean_note(p_note text) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT CASE WHEN length(n) <= 80 AND n !~ '[[:cntrl:]]' AND n !~ '[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]' THEN n END
      FROM (SELECT btrim(coalesce(p_note, '')) AS n) t;
$$;

-- How many live listings an account has, leaving one out (0 for none).
CREATE OR REPLACE FUNCTION accounts.market_live_count(p_account_id int, p_except bigint) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT count(*)::int
      FROM public.market_offer o
     WHERE o.account_id = p_account_id
       AND o.id <> coalesce(p_except, 0)
       AND o.staff_removed_at IS NULL
       AND o.withdrawn_at IS NULL
       AND o.bumped_at > now() - interval '7 days';
$$;

-- Deletes every listing past its time: expired, or taken down, more than
-- thirty days after its seven were up; or removed by staff more than seven
-- days ago.
CREATE OR REPLACE FUNCTION accounts.market_purge() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    DELETE FROM public.market_offer o
     WHERE (o.staff_removed_at IS NULL AND o.bumped_at < now() - interval '37 days')
        OR o.staff_removed_at < now() - interval '7 days';
$$;

-- ---------------------------------------------------------------------------
-- the owner's writes
-- ---------------------------------------------------------------------------

-- Posts a listing, or updates and bumps the one for the same item and side.
-- result: 'ok' (with the listing's id) | 'not_found' | 'banned' | 'muted' |
-- 'bad_side' | 'bad_item' | 'bad_quantity' | 'bad_price' | 'bad_note' |
-- 'limit' | 'removed'.
CREATE OR REPLACE FUNCTION accounts.market_post(p_username text, p_side int, p_item int, p_quantity int, p_price int, p_note text)
RETURNS TABLE (result text, id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_author record;
    v_note text := accounts.market_clean_note(p_note);
    v_existing record;
BEGIN
    v_author := accounts.market_author(p_username);
    IF v_author.result <> 'ok' THEN
        RETURN QUERY SELECT v_author.result, NULL::bigint; RETURN;
    END IF;
    IF p_side IS NULL OR p_side NOT IN (0, 1) THEN
        RETURN QUERY SELECT 'bad_side'::text, NULL::bigint; RETURN;
    END IF;
    IF p_item IS NULL OR p_item < 0 OR p_item > 65535 THEN
        RETURN QUERY SELECT 'bad_item'::text, NULL::bigint; RETURN;
    END IF;
    IF p_quantity IS NULL OR p_quantity < 1 THEN
        RETURN QUERY SELECT 'bad_quantity'::text, NULL::bigint; RETURN;
    END IF;
    IF p_price IS NULL OR p_price < 1 THEN
        RETURN QUERY SELECT 'bad_price'::text, NULL::bigint; RETURN;
    END IF;
    IF v_note IS NULL THEN
        RETURN QUERY SELECT 'bad_note'::text, NULL::bigint; RETURN;
    END IF;

    -- Two tabs posting at once must not both pass the limit.
    PERFORM pg_advisory_xact_lock(hashtext('market:' || v_author.account_id));
    PERFORM accounts.market_purge();

    SELECT o.id, o.note, o.staff_removed_at INTO v_existing
      FROM public.market_offer o
     WHERE o.account_id = v_author.account_id AND o.item = p_item AND o.side = p_side
       FOR UPDATE;

    IF v_existing.staff_removed_at IS NOT NULL THEN
        RETURN QUERY SELECT 'removed'::text, NULL::bigint; RETURN;
    END IF;
    IF v_author.muted AND v_note <> '' AND v_note IS DISTINCT FROM v_existing.note THEN
        RETURN QUERY SELECT 'muted'::text, NULL::bigint; RETURN;
    END IF;
    IF accounts.market_live_count(v_author.account_id, v_existing.id) >= 20 THEN
        RETURN QUERY SELECT 'limit'::text, NULL::bigint; RETURN;
    END IF;

    RETURN QUERY
    INSERT INTO public.market_offer AS m (account_id, side, item, quantity, price, note, posted_at, bumped_at)
    VALUES (v_author.account_id, p_side, p_item, p_quantity, p_price, v_note, now(), now())
    ON CONFLICT (account_id, item, side) DO UPDATE
       SET quantity = excluded.quantity,
           price = excluded.price,
           note = excluded.note,
           bumped_at = excluded.bumped_at,
           withdrawn_at = NULL
    RETURNING 'ok'::text, m.id;
END;
$$;

-- The caller's own listing, locked, or a result saying why not: 'not_found'
-- for a listing that is not theirs or was taken down, 'removed' for one
-- staff removed.
CREATE OR REPLACE FUNCTION accounts.market_own(p_username text, p_id bigint, OUT result text, OUT account_id int, OUT muted boolean, OUT note text, OUT live boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_author record;
    v_row record;
BEGIN
    v_author := accounts.market_author(p_username);
    result := v_author.result;
    account_id := v_author.account_id;
    muted := v_author.muted;
    IF result <> 'ok' THEN RETURN; END IF;

    PERFORM pg_advisory_xact_lock(hashtext('market:' || v_author.account_id));
    SELECT o.note, o.staff_removed_at, o.bumped_at INTO v_row
      FROM public.market_offer o
     WHERE o.id = p_id AND o.account_id = v_author.account_id AND o.withdrawn_at IS NULL
       FOR UPDATE;

    IF NOT FOUND THEN
        result := 'not_found';
    ELSIF v_row.staff_removed_at IS NOT NULL THEN
        result := 'removed';
    ELSE
        note := v_row.note;
        live := v_row.bumped_at > now() - interval '7 days';
    END IF;
END;
$$;

-- Resets a listing's seven days; on an expired one this is renewing it.
-- 'ok' | 'not_found' | 'banned' | 'removed' | 'limit'.
CREATE OR REPLACE FUNCTION accounts.market_bump(p_username text, p_id bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_own record;
BEGIN
    v_own := accounts.market_own(p_username, p_id);
    IF v_own.result <> 'ok' THEN RETURN v_own.result; END IF;
    IF NOT v_own.live AND accounts.market_live_count(v_own.account_id, p_id) >= 20 THEN
        RETURN 'limit';
    END IF;
    UPDATE public.market_offer SET bumped_at = now() WHERE id = p_id;
    RETURN 'ok';
END;
$$;

-- Changes a listing's quantity, price and note, and bumps it.
-- 'ok' | 'not_found' | 'banned' | 'removed' | 'muted' | 'bad_quantity' |
-- 'bad_price' | 'bad_note' | 'limit'.
CREATE OR REPLACE FUNCTION accounts.market_edit(p_username text, p_id bigint, p_quantity int, p_price int, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_own record;
    v_note text := accounts.market_clean_note(p_note);
BEGIN
    v_own := accounts.market_own(p_username, p_id);
    IF v_own.result <> 'ok' THEN RETURN v_own.result; END IF;
    IF p_quantity IS NULL OR p_quantity < 1 THEN RETURN 'bad_quantity'; END IF;
    IF p_price IS NULL OR p_price < 1 THEN RETURN 'bad_price'; END IF;
    IF v_note IS NULL THEN RETURN 'bad_note'; END IF;
    IF v_own.muted AND v_note <> '' AND v_note <> v_own.note THEN RETURN 'muted'; END IF;
    IF NOT v_own.live AND accounts.market_live_count(v_own.account_id, p_id) >= 20 THEN
        RETURN 'limit';
    END IF;
    UPDATE public.market_offer
       SET quantity = p_quantity, price = p_price, note = v_note, bumped_at = now()
     WHERE id = p_id;
    RETURN 'ok';
END;
$$;

-- Takes a listing down: hidden at once, kept (with its posted_at) until the
-- purge, so posting it again does not make it new. A listing staff removed
-- stays until its seven days are up. 'ok' | 'not_found' | 'banned' |
-- 'removed'.
CREATE OR REPLACE FUNCTION accounts.market_delete(p_username text, p_id bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_own record;
BEGIN
    v_own := accounts.market_own(p_username, p_id);
    IF v_own.result <> 'ok' THEN RETURN v_own.result; END IF;
    UPDATE public.market_offer SET withdrawn_at = now() WHERE id = p_id;
    RETURN 'ok';
END;
$$;

-- ---------------------------------------------------------------------------
-- the reads
-- ---------------------------------------------------------------------------

-- The caller's own listings: live, expired (for thirty days) and removed by
-- staff (for seven days), newest posted first. An unknown name has none.
CREATE OR REPLACE FUNCTION accounts.market_mine(p_username text)
RETURNS TABLE (id bigint, side int, item int, quantity int, price int, note text,
               posted_at timestamptz, bumped_at timestamptz, state text,
               staff_removed_at timestamptz, staff_reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT o.id, o.side::int, o.item, o.quantity, o.price, o.note, o.posted_at, o.bumped_at,
           CASE
               WHEN o.staff_removed_at IS NOT NULL THEN 'removed'
               WHEN o.bumped_at > now() - interval '7 days' THEN 'live'
               ELSE 'expired'
           END,
           o.staff_removed_at, o.staff_reason
      FROM public.market_offer o
      JOIN public.account a ON a.id = o.account_id
     WHERE a.username = p_username
       AND o.withdrawn_at IS NULL
       AND ((o.staff_removed_at IS NULL AND o.bumped_at > now() - interval '37 days')
            OR o.staff_removed_at > now() - interval '7 days')
     ORDER BY o.posted_at DESC, o.id DESC;
$$;

-- The live listings anyone may see, with each poster's presence on the public
-- profile: logged_in is the world they are on (0 when not in the game) and
-- logout_time when they last left. Banned posters' listings are left out.
--
-- p_item narrows to one item, p_side to one side, p_items to a set of items
-- (the website's name search); NULL for any. With p_item, sellers come first,
-- cheapest first, then buyers, highest first. Without, newest posted first.
-- p_limit is clamped to 1..200.
CREATE OR REPLACE FUNCTION accounts.market_offers(p_item int, p_side int, p_items int[], p_limit int)
RETURNS TABLE (id bigint, side int, item int, quantity int, price int, note text,
               posted_at timestamptz, bumped_at timestamptz,
               username text, logged_in int, logout_time timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT o.id, o.side::int, o.item, o.quantity, o.price, o.note, o.posted_at, o.bumped_at,
           a.username, coalesce(l.logged_in, 0), l.logout_time
      FROM public.market_offer o
      JOIN public.account a ON a.id = o.account_id
      LEFT JOIN public.account_login l ON l.account_id = a.id AND l.profile = accounts.public_profile()
     WHERE o.staff_removed_at IS NULL
       AND o.withdrawn_at IS NULL
       AND o.bumped_at > now() - interval '7 days'
       AND (a.banned_until IS NULL OR a.banned_until <= now())
       AND (p_item IS NULL OR o.item = p_item)
       AND (p_side IS NULL OR o.side = p_side)
       AND (p_items IS NULL OR o.item = ANY (p_items))
     ORDER BY CASE WHEN p_item IS NULL THEN o.posted_at END DESC,
              o.side,
              CASE WHEN o.side = 0 THEN o.price END ASC,
              CASE WHEN o.side = 1 THEN o.price END DESC,
              o.posted_at, o.id
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 200);
$$;

-- ---------------------------------------------------------------------------
-- staff
-- ---------------------------------------------------------------------------

-- Removes a live or expired listing, with a reason its owner will see.
-- 'ok' | 'forbidden' | 'not_found' | 'bad_reason'.
CREATE OR REPLACE FUNCTION accounts.staff_market_remove(p_actor text, p_id bigint, p_reason text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_reason text := btrim(coalesce(p_reason, ''));
BEGIN
    IF NOT accounts.is_staff(p_actor) THEN RETURN 'forbidden'; END IF;
    IF length(v_reason) < 1 OR length(v_reason) > 200 OR v_reason ~ '[[:cntrl:]]' OR v_reason ~ '[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]' THEN
        RETURN 'bad_reason';
    END IF;
    UPDATE public.market_offer
       SET staff_removed_at = now(), staff_removed_by = p_actor, staff_reason = v_reason
     WHERE id = p_id AND staff_removed_at IS NULL AND withdrawn_at IS NULL;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    RETURN 'ok';
END;
$$;

-- ---------------------------------------------------------------------------
-- grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION accounts.market_author(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_clean_note(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_live_count(int, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_purge() FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_own(text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_post(text, int, int, int, int, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_bump(text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_edit(text, bigint, int, int, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_delete(text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_mine(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.market_offers(int, int, int[], int) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.staff_market_remove(text, bigint, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION accounts.market_post(text, int, int, int, int, text) TO website;
GRANT EXECUTE ON FUNCTION accounts.market_bump(text, bigint) TO website;
GRANT EXECUTE ON FUNCTION accounts.market_edit(text, bigint, int, int, text) TO website;
GRANT EXECUTE ON FUNCTION accounts.market_delete(text, bigint) TO website;
GRANT EXECUTE ON FUNCTION accounts.market_mine(text) TO website;
GRANT EXECUTE ON FUNCTION accounts.market_offers(int, int, int[], int) TO website;
GRANT EXECUTE ON FUNCTION accounts.staff_market_remove(text, bigint, text) TO website;

-- rollback:
--
-- Drops the board and every listing on it. The website's market pages say
-- the market is unavailable without it.
--
-- DROP FUNCTION IF EXISTS accounts.staff_market_remove(text, bigint, text);
-- DROP FUNCTION IF EXISTS accounts.market_offers(int, int, int[], int);
-- DROP FUNCTION IF EXISTS accounts.market_mine(text);
-- DROP FUNCTION IF EXISTS accounts.market_delete(text, bigint);
-- DROP FUNCTION IF EXISTS accounts.market_edit(text, bigint, int, int, text);
-- DROP FUNCTION IF EXISTS accounts.market_bump(text, bigint);
-- DROP FUNCTION IF EXISTS accounts.market_post(text, int, int, int, int, text);
-- DROP FUNCTION IF EXISTS accounts.market_own(text, bigint);
-- DROP FUNCTION IF EXISTS accounts.market_purge();
-- DROP FUNCTION IF EXISTS accounts.market_live_count(int, bigint);
-- DROP FUNCTION IF EXISTS accounts.market_clean_note(text);
-- DROP FUNCTION IF EXISTS accounts.market_author(text);
-- DROP TABLE IF EXISTS "market_offer";
