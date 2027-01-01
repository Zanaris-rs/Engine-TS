-- Behaviour test for migration 020_market. Run it against a database with
-- 020 applied, as a superuser:
--
--   psql -v ON_ERROR_STOP=1 -f prisma/postgres/tests/020_market.sql
--
-- It makes its own accounts and listings inside one transaction and rolls
-- everything back. It prints "market tests: all passed", or stops at the
-- first assertion that fails.
\set ON_ERROR_STOP 1
BEGIN;

INSERT INTO public.account (username, password, email, email_normalized, staffmodlevel)
VALUES ('mt_a', 'x', 'mt_a@test.invalid', 'mt_a@test.invalid', 0),
       ('mt_b', 'x', 'mt_b@test.invalid', 'mt_b@test.invalid', 0),
       ('mt_muted', 'x', 'mt_muted@test.invalid', 'mt_muted@test.invalid', 0),
       ('mt_staff', 'x', 'mt_staff@test.invalid', 'mt_staff@test.invalid', 3);

SET ROLE website;

DO $$
DECLARE r record; v text; n int; id1 bigint; id2 bigint;
BEGIN
    -- post, then re-post the same item and side: one row, posted_at kept
    SELECT * INTO r FROM accounts.market_post('mt_a', 0, 60379, 100, 250, 'at draynor');
    ASSERT r.result = 'ok', 'post: ' || r.result;
    id1 := r.id;
    PERFORM pg_sleep(0.01);
    SELECT * INTO r FROM accounts.market_post('mt_a', 0, 60379, 50, 240, 'at draynor');
    ASSERT r.result = 'ok' AND r.id = id1, 'repost same row';
    SELECT count(*) INTO n FROM accounts.market_mine('mt_a');
    ASSERT n = 1, 'one row after repost, got ' || n;
    SELECT * INTO r FROM accounts.market_mine('mt_a');
    ASSERT r.quantity = 50 AND r.price = 240 AND r.state = 'live', 'repost updated, posted kept';

    -- buy side is its own slot
    SELECT * INTO r FROM accounts.market_post('mt_a', 1, 60379, 10, 200, '');
    ASSERT r.result = 'ok' AND r.id <> id1, 'buy side separate';
    id2 := r.id;

    -- validation
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 2, 60379, 1, 1, '')) = 'bad_side', 'bad_side';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, -1, 1, 1, '')) = 'bad_item', 'bad_item';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 1, 0, 1, '')) = 'bad_quantity', 'bad_quantity';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 1, 1, 0, '')) = 'bad_price', 'bad_price';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 1, 1, 1, repeat('x', 81))) = 'bad_note', 'bad_note long';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 1, 1, 1, E'a\tb')) = 'bad_note', 'bad_note control';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 1, 1, 1, repeat('x', 80))) = 'ok', '80 ok';
    ASSERT (SELECT result FROM accounts.market_post('nobody_here', 0, 1, 1, 1, '')) = 'not_found', 'not_found';

    -- public read: sell cheapest first, then buy highest first, presence columns
    SELECT count(*) INTO n FROM accounts.market_offers(60379, NULL, NULL, 50) WHERE username = 'mt_a';
    ASSERT n = 2, 'two offers on 60379, got ' || n;
    SELECT * INTO r FROM accounts.market_offers(60379, NULL, NULL, 50) LIMIT 1;
    ASSERT r.side = 0 AND r.username = 'mt_a', 'sell first';
    ASSERT (SELECT count(*) FROM accounts.market_offers(NULL, 1, NULL, 50) WHERE username = 'mt_a') = 1, 'side filter';
    ASSERT (SELECT count(*) FROM accounts.market_offers(NULL, NULL, ARRAY[60379], 50) WHERE username = 'mt_a') = 2, 'items filter';
    ASSERT (SELECT count(*) FROM accounts.market_offers(NULL, NULL, ARRAY[]::int[], 50)) = 0, 'empty items filter matches nothing';

    -- someone else's id
    ASSERT accounts.market_bump('mt_b', id1) = 'not_found', 'bump other';
    ASSERT accounts.market_edit('mt_b', id1, 1, 1, '') = 'not_found', 'edit other';
    ASSERT accounts.market_delete('mt_b', id1) = 'not_found', 'delete other';

    -- edit and bump own
    ASSERT accounts.market_edit('mt_a', id1, 7, 7, 'changed') = 'ok', 'edit own';
    ASSERT accounts.market_edit('mt_a', id1, 0, 7, '') = 'bad_quantity', 'edit validates';
    ASSERT accounts.market_bump('mt_a', id1) = 'ok', 'bump own';

    -- limit: 20 live listings
    FOR n IN 61000..61016 LOOP
        SELECT result INTO v FROM accounts.market_post('mt_a', 0, n, 1, 1, '');
        ASSERT v = 'ok', 'fill ' || n || ' ' || v;
    END LOOP;
    SELECT count(*) INTO n FROM accounts.market_mine('mt_a') WHERE state = 'live';
    ASSERT n = 20, 'expected 20 live, got ' || n;
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 61017, 1, 1, '')) = 'limit', '21st refused';
END $$;

RESET ROLE;
-- take one down, fill back to 20
DO $$
DECLARE v text; id3 bigint;
BEGIN
    SELECT o.id INTO id3 FROM public.market_offer o JOIN public.account a ON a.id = o.account_id
     WHERE a.username = 'mt_a' AND o.item = 1;
    ASSERT accounts.market_delete('mt_a', id3) = 'ok', 'delete own';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 62000, 1, 1, '')) = 'ok', 'back to 20';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 62002, 1, 1, '')) = 'limit', 'limit';
    UPDATE public.market_offer SET posted_at = now() - interval '2 days', bumped_at = now() - interval '2 days' WHERE item = 61000;
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 61000, 2, 2, '')) = 'ok', 'update under limit';
    ASSERT (SELECT posted_at < now() - interval '1 day' AND bumped_at > now() - interval '1 second' FROM public.market_offer WHERE item = 61000), 'repost keeps posted_at, resets bumped_at';

    -- expiry: an 8-day-old listing is hidden publicly, shown as expired to its owner, renewable
    UPDATE public.market_offer SET bumped_at = now() - interval '8 days'
     WHERE item = 61001 AND account_id = (SELECT id FROM public.account WHERE username = 'mt_a');
    ASSERT (SELECT count(*) FROM accounts.market_offers(61001, NULL, NULL, 50)) = 0, 'expired hidden';
    ASSERT (SELECT state FROM accounts.market_mine('mt_a') WHERE item = 61001) = 'expired', 'expired state';
    -- 19 live now: posting a new item works, then renewing the expired one hits the limit
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 62001, 1, 1, '')) = 'ok', 'new after expiry';
    ASSERT accounts.market_bump('mt_a', (SELECT id FROM accounts.market_mine('mt_a') WHERE item = 61001)) = 'limit', 'renew over limit';

    -- 38 days old: purged by the next post
    UPDATE public.market_offer SET bumped_at = now() - interval '38 days' WHERE item = 61001;
    PERFORM accounts.market_post('mt_b', 0, 60995, 1, 1, '');
    ASSERT NOT EXISTS (SELECT 1 FROM public.market_offer WHERE item = 61001), 'purged';
END $$;

SET ROLE website;
DO $$
DECLARE v text; id1 bigint;
BEGIN
    -- staff removal
    SELECT id INTO id1 FROM accounts.market_mine('mt_a') WHERE item = 60379 AND side = 0;
    ASSERT accounts.staff_market_remove('mt_a', id1, 'x') = 'forbidden', 'not staff';
    ASSERT accounts.staff_market_remove('mt_staff', id1, '') = 'bad_reason', 'reason required';
    ASSERT accounts.staff_market_remove('mt_staff', id1, 'Scam note') = 'ok', 'staff remove';
    ASSERT accounts.staff_market_remove('mt_staff', id1, 'again') = 'not_found', 'already removed';
    ASSERT (SELECT count(*) FROM accounts.market_offers(60379, 0, NULL, 50)) = 0, 'removed hidden';
    ASSERT (SELECT state || '/' || staff_reason FROM accounts.market_mine('mt_a') WHERE id = id1) = 'removed/Scam note', 'owner sees reason';
    ASSERT (SELECT result FROM accounts.market_post('mt_a', 0, 60379, 1, 1, '')) = 'removed', 'slot held';
    ASSERT accounts.market_delete('mt_a', id1) = 'removed', 'cannot delete removed';
    ASSERT accounts.market_bump('mt_a', id1) = 'removed', 'cannot bump removed';
END $$;

RESET ROLE;
DO $$
DECLARE id1 bigint;
BEGIN
    -- mute: words refused, trading not
    UPDATE public.account SET muted_until = now() + interval '1 day' WHERE username = 'mt_muted';
    ASSERT (SELECT result FROM accounts.market_post('mt_muted', 0, 60995, 1, 1, 'hello')) = 'muted', 'muted note';
    ASSERT (SELECT result FROM accounts.market_post('mt_muted', 0, 60995, 1, 1, '')) = 'ok', 'muted empty note ok';
    SELECT id INTO id1 FROM accounts.market_mine('mt_muted') WHERE item = 60995;
    ASSERT accounts.market_edit('mt_muted', id1, 5, 5, '') = 'ok', 'muted price change ok';
    ASSERT accounts.market_edit('mt_muted', id1, 5, 5, 'hi') = 'muted', 'muted edit note';
    ASSERT accounts.market_bump('mt_muted', id1) = 'ok', 'muted bump ok';
    -- a note written before the mute can be kept unchanged
    UPDATE public.market_offer SET note = 'old words' WHERE id = id1;
    ASSERT accounts.market_edit('mt_muted', id1, 6, 6, 'old words') = 'ok', 'muted unchanged note ok';

    -- ban: writes refused, listings hidden
    UPDATE public.account SET banned_until = now() + interval '1 day' WHERE username = 'mt_muted';
    ASSERT accounts.market_bump('mt_muted', id1) = 'banned', 'banned write';
    ASSERT (SELECT count(*) FROM accounts.market_offers(60995, NULL, NULL, 50) WHERE username = 'mt_muted') = 0, 'banned hidden';
END $$;

RESET ROLE;
DO $$
DECLARE r record; id1 bigint; posted timestamptz;
BEGIN
    -- taking a listing down forgets nothing: posting it again brings back the
    -- same row with its posted_at, so a repost cannot jump to the top
    SELECT * INTO r FROM accounts.market_post('mt_b', 1, 60500, 3, 300, 'first words');
    ASSERT r.result = 'ok', 'withdraw: post ' || r.result;
    id1 := r.id;
    UPDATE public.market_offer SET posted_at = now() - interval '3 days' WHERE id = id1;
    SELECT o.posted_at INTO posted FROM public.market_offer o WHERE o.id = id1;
    ASSERT accounts.market_delete('mt_b', id1) = 'ok', 'withdraw: take down';
    ASSERT NOT EXISTS (SELECT 1 FROM accounts.market_mine('mt_b') WHERE id = id1), 'withdrawn gone from mine';
    ASSERT NOT EXISTS (SELECT 1 FROM accounts.market_offers(60500, NULL, NULL, 50) WHERE id = id1), 'withdrawn gone from offers';
    ASSERT accounts.market_delete('mt_b', id1) = 'not_found', 'withdrawn: delete again';
    ASSERT accounts.market_bump('mt_b', id1) = 'not_found', 'withdrawn: bump';
    ASSERT accounts.market_edit('mt_b', id1, 1, 1, '') = 'not_found', 'withdrawn: edit';
    ASSERT accounts.staff_market_remove('mt_staff', id1, 'x') = 'not_found', 'withdrawn: staff remove';
    SELECT * INTO r FROM accounts.market_post('mt_b', 1, 60500, 4, 310, '');
    ASSERT r.result = 'ok' AND r.id = id1, 'repost after take down is the same row';
    ASSERT (SELECT o.posted_at = posted FROM public.market_offer o WHERE o.id = id1), 'repost after take down keeps posted_at';
    ASSERT (SELECT state FROM accounts.market_mine('mt_b') WHERE id = id1) = 'live', 'repost after take down is live';
    ASSERT EXISTS (SELECT 1 FROM accounts.market_offers(60500, NULL, NULL, 50) WHERE id = id1), 'repost after take down is public';

    -- invisible format characters cannot reorder what a note or reason shows
    ASSERT (SELECT result FROM accounts.market_post('mt_b', 0, 60501, 1, 1, E'abc\u202Edef')) = 'bad_note', 'bidi override note';
    ASSERT (SELECT result FROM accounts.market_post('mt_b', 0, 60501, 1, 1, E'a\u200Bb')) = 'bad_note', 'zero-width note';
    ASSERT accounts.staff_market_remove('mt_staff', id1, E'scam\u2066x') = 'bad_reason', 'bidi isolate reason';
END $$;

DO $$ BEGIN RAISE NOTICE 'market tests: all passed'; END $$;

ROLLBACK;
