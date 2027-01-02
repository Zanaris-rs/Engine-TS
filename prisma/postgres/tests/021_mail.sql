-- Behaviour test for migration 021_mail. Run it against a database with 021
-- applied, as a superuser:
--
--   psql -v ON_ERROR_STOP=1 -f prisma/postgres/tests/021_mail.sql
--
-- It makes its own accounts inside one transaction and rolls everything
-- back. It prints "mail tests: all passed", or stops at the first assertion
-- that fails. The site allowance is tested by filling mail_send as the
-- superuser, which the website role cannot do.
\set ON_ERROR_STOP 1
BEGIN;

-- Start from an empty allowance, whatever the database already holds.
DELETE FROM public.mail_send;

INSERT INTO public.account (username, password, email, email_normalized, staffmodlevel, invites_enabled)
VALUES ('ml_inviter', '$2a$10$abcdefghijklmnopqrstuuKsZ0mM2zP0oIc0Vt3VZ0uX1yS4mTzq6', 'ml_inviter@test.invalid', 'ml_inviter@test.invalid', 0, true),
       ('ml_off', 'x', 'ml_off@test.invalid', 'ml_off@test.invalid', 0, false),
       ('ml_player', '$2a$10$abcdefghijklmnopqrstuuKsZ0mM2zP0oIc0Vt3VZ0uX1yS4mTzq6', 'Ml.Player+rs@Test.invalid', 'mlplayer@test.invalid', 0, false),
       ('ml_staff', 'x', 'ml_staff@test.invalid', 'ml_staff@test.invalid', 2, false);

INSERT INTO public.login_attempt (username, ip) VALUES ('ml_player', '10.0.0.9');

SET ROLE website;

DO $$
DECLARE r record; n int; k1 text := repeat('a', 64); k2 text := repeat('b', 64);
        t1 text := repeat('1', 64); t2 text := repeat('2', 64); t3 text := repeat('3', 64);
        h text := '$2a$10$ABCDEFGHIJKLMNOPQRSTUuKsZ0mM2zP0oIc0Vt3VZ0uX1yS4mTzq6';
BEGIN
    -- invite mail: makes a link and answers with it
    SELECT * INTO r FROM accounts.invite_mail('ml_inviter', '0123456789ABCDEF', k1);
    ASSERT r.result = 'ok' AND r.code = '0123456789ABCDEF' AND r.expires_at > now(), 'invite_mail ok: ' || r.result;
    SELECT count(*) INTO n FROM accounts.invites('ml_inviter') WHERE code = '0123456789ABCDEF';
    ASSERT n = 1, 'the link is in the maker''s list';

    -- the same address again within the week, from the same or anyone
    ASSERT (SELECT result FROM accounts.invite_mail('ml_inviter', '0123456789ABCDEG', k1)) = 'recipient_recent', 'recipient_recent';
    -- and the refused call left no link behind
    ASSERT (SELECT count(*) FROM accounts.invites('ml_inviter')) = 1, 'no link left by a refusal';

    -- validation and the maker's flag
    ASSERT (SELECT result FROM accounts.invite_mail('ml_inviter', '0123456789ABCDEH', 'nothex')) = 'invalid', 'bad key';
    ASSERT (SELECT result FROM accounts.invite_mail('ml_inviter', 'lower', k2)) = 'invalid', 'bad code';
    ASSERT (SELECT result FROM accounts.invite_mail('ml_off', '0123456789ABCDEH', k2)) = 'disabled', 'disabled';
    ASSERT (SELECT result FROM accounts.invite_mail('nobody_here', '0123456789ABCDEH', k2)) = 'disabled', 'no account';

    -- a collision with an existing code is invite_create's retry, nothing recorded
    ASSERT (SELECT result FROM accounts.invite_mail('ml_inviter', '0123456789ABCDEF', k2)) = 'retry', 'retry';

    -- ten a day per maker
    FOR i IN 1..9 LOOP
        SELECT * INTO r FROM accounts.invite_mail('ml_inviter', '0123456789ABCD' || lpad(i::text, 2, '0'),
                                                  lpad(to_hex(i), 64, 'c'));
        ASSERT r.result = 'ok', 'invite ' || i || ': ' || r.result;
    END LOOP;
    ASSERT (SELECT result FROM accounts.invite_mail('ml_inviter', '0123456789ABCDZZ', k2)) = 'mail_too_many', 'mail_too_many';

    -- recovery: a mismatch, the normalised match, staff
    SELECT * INTO r FROM accounts.recovery_begin('ml_player', 'someone@test.invalid', t1, '10.0.0.1');
    ASSERT r.result = 'no_match' AND r.email IS NULL, 'no_match: ' || r.result;
    SELECT * INTO r FROM accounts.recovery_begin('ml_staff', 'ml_staff@test.invalid', t1, '10.0.0.1');
    ASSERT r.result = 'staff' AND r.email IS NULL, 'staff: ' || r.result;
    SELECT * INTO r FROM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', t1, '10.0.0.1');
    ASSERT r.result = 'ok' AND r.email = 'Ml.Player+rs@Test.invalid', 'recovery ok sends to the typed address: ' || r.result;

    SELECT * INTO r FROM accounts.recovery_check(t1);
    ASSERT r.result = 'ok' AND r.username = 'ml_player', 'check ok';
    ASSERT (SELECT result FROM accounts.recovery_check(t3)) = 'invalid', 'check unknown';
    ASSERT (SELECT count(*) FROM accounts.recovery_check(t3)) = 1, 'check answers one row';

    -- a second link kills the first
    SELECT * INTO r FROM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', t2, '10.0.0.1');
    ASSERT r.result = 'ok', 'second link';
    ASSERT (SELECT result FROM accounts.recovery_check(t1)) = 'invalid', 'first link dead';
    ASSERT (SELECT result FROM accounts.recovery_finish(t1, h)) = 'invalid', 'finish with dead link';

    -- finishing sets the password, kills the link, clears failed logins
    SELECT * INTO r FROM accounts.recovery_finish(t2, h);
    ASSERT r.result = 'ok' AND r.username = 'ml_player', 'finish ok';
    ASSERT (SELECT accounts.password_salt('ml_player')) = substring(h from 1 for 29), 'password set';
    ASSERT (SELECT result FROM accounts.recovery_finish(t2, h)) = 'invalid', 'link works once';
    ASSERT (SELECT result FROM accounts.recovery_check(t2)) = 'invalid', 'check after use';

    -- three recovery messages a day per account
    ASSERT (SELECT result FROM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', t3, '10.0.0.2')) = 'ok', 'third';
    ASSERT (SELECT result FROM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', repeat('4', 64), '10.0.0.2')) = 'too_many',
        'three messages a day per account';
    -- that was the fifth ask for the name today; the sixth is refused earlier
    ASSERT (SELECT result FROM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', repeat('4', 64), '10.0.0.5')) = 'rate_limited',
        'five asks a day for one name';

    -- ten asks an hour from one address, whatever the name
    FOR i IN 1..10 LOOP
        PERFORM accounts.recovery_begin('ml_x' || i, 'x@test.invalid', repeat('5', 64), '10.0.0.3');
    END LOOP;
    ASSERT (SELECT result FROM accounts.recovery_begin('ml_y', 'x@test.invalid', repeat('5', 64), '10.0.0.3')) = 'rate_limited', 'ip limit';

    -- shape guards are bugs on the site's side, not answers
    BEGIN
        PERFORM accounts.recovery_begin('ml_player', 'mlplayer@test.invalid', 'short', '10.0.0.4');
        ASSERT false, 'bad token hash accepted';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
    BEGIN
        PERFORM accounts.recovery_finish(t3, 'plaintext');
        ASSERT false, 'non-bcrypt password accepted';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
END $$;

RESET ROLE;

DO $$
BEGIN
    ASSERT NOT EXISTS (SELECT 1 FROM public.login_attempt WHERE username = 'ml_player'), 'failed logins cleared';
    ASSERT (SELECT count(*) FROM public.mail_send WHERE kind = 'recovery') = 3, 'three recovery messages recorded';
    ASSERT (SELECT count(*) FROM public.mail_send WHERE kind = 'invite') = 10, 'ten invite messages recorded';
END $$;

-- the allowance: 60 a day for invites, 90 for recovery, 2,900 a month
INSERT INTO public.mail_send (kind, account_id, created_at)
SELECT 'invite', 0, now() - interval '1 minute' FROM generate_series(1, 44);
-- 13 sent above and 44 more: 57 today. ml_inviter is at its own ten, so a
-- second maker takes the last three places.
UPDATE public.account SET invites_enabled = true WHERE username = 'ml_off';
SET ROLE website;
DO $$
BEGIN
    ASSERT (SELECT result FROM accounts.invite_mail('ml_off', 'ZZZZ456789ABCD01', repeat('d', 64))) = 'ok', '58th';
    ASSERT (SELECT result FROM accounts.invite_mail('ml_off', 'ZZZZ456789ABCD02', repeat('e', 64))) = 'ok', '59th';
    ASSERT (SELECT result FROM accounts.invite_mail('ml_off', 'ZZZZ456789ABCD03', repeat('f', 64))) = 'ok', '60th';
    ASSERT (SELECT result FROM accounts.invite_mail('ml_off', 'ZZZZ456789ABCD04', repeat('0', 64))) = 'quota', 'invites stop at 60';
END $$;
RESET ROLE;
INSERT INTO public.mail_send (kind, account_id, created_at)
SELECT 'recovery', 0, now() - interval '1 minute' FROM generate_series(1, 29);
DELETE FROM public.recovery_attempt;
SET ROLE website;
DO $$
BEGIN
    -- 89 today: recovery still has one place
    ASSERT (SELECT result FROM accounts.recovery_begin('nobody_a', 'x@test.invalid', repeat('6', 64), '10.0.1.1')) = 'no_match', '89: room';
    -- a no_match records no message, so it is still 89; fill the last place
END $$;
RESET ROLE;
INSERT INTO public.mail_send (kind, account_id) VALUES ('recovery', 0);
SET ROLE website;
DO $$
BEGIN
    ASSERT (SELECT result FROM accounts.recovery_begin('nobody_b', 'x@test.invalid', repeat('7', 64), '10.0.1.1')) = 'quota', 'recovery stops at 90';
END $$;
RESET ROLE;
-- the month: old-but-this-month rows count; last month's do not
DELETE FROM public.mail_send;
INSERT INTO public.mail_send (kind, account_id, created_at)
SELECT 'recovery', 0, greatest(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', now() - interval '2 days')
  FROM generate_series(1, 2900);
SET ROLE website;
DO $$
BEGIN
    ASSERT (SELECT result FROM accounts.recovery_begin('nobody_c', 'x@test.invalid', repeat('8', 64), '10.0.1.2')) = 'quota', 'month cap';
END $$;
RESET ROLE;
-- Last month, and outside the 24 hours too, even on the first of the month.
UPDATE public.mail_send
   SET created_at = least(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second',
                          now() - interval '25 hours');
SET ROLE website;
DO $$
BEGIN
    ASSERT (SELECT result FROM accounts.recovery_begin('nobody_d', 'x@test.invalid', repeat('9', 64), '10.0.1.2')) = 'no_match', 'last month does not count';
END $$;

-- the website role reads none of the new tables, and cannot call the helper
DO $$
BEGIN
    BEGIN PERFORM 1 FROM public.mail_send; ASSERT false, 'read mail_send';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM public.recovery_token; ASSERT false, 'read recovery_token';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM public.recovery_attempt; ASSERT false, 'read recovery_attempt';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM accounts.mail_room('invite'); ASSERT false, 'called mail_room';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM accounts.reap();
END $$;

RESET ROLE;
\echo 'mail tests: all passed'
ROLLBACK;
