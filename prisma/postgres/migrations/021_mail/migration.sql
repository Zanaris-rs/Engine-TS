-- 021_mail: the site sends mail. Invite links, and password recovery.
--
-- Until now the site had no mailer, so a forgotten password needed staff and
-- an invite link had to be copied by hand. The website now sends through
-- Resend, whose free plan allows 100 messages a day and 3,000 a month. This
-- migration decides who may cause a message and keeps the site inside that
-- allowance. The website does the sending; it asks here first, every time.
--
-- ## The allowance
--
-- Every message is a row of mail_send, written in the same transaction that
-- decides it may go. Across the whole site:
--
-- - **90 a day** (a rolling 24 hours), of which invites may use **60**. The
--   thirty held back are for recovery, so a busy day of invites cannot stop
--   a player getting back into their account.
-- - **2,900 a calendar month** (UTC), the plan's 3,000 less a margin.
--
-- Past either, the answer is 'quota' and nothing is recorded.
--
-- ## Invite mail
--
-- `accounts.invite_mail` makes a fresh link and records its message in one
-- go, so a refused message never leaves an unwanted link behind. Its rules
-- are invite_create's (the maker's flag, twenty live links, a hundred a
-- day) and three more:
--
-- - ten invite messages a day per maker;
-- - one invite message a week to the same address, from anyone. The site
--   sends an HMAC of the normalised address, never the address, so this
--   table cannot be read back into a mailing list;
-- - the site allowance above.
--
-- ## Recovery
--
-- A player who gives their username and the email on the account gets a
-- link that works once, for thirty minutes. The link's token is 32 random
-- bytes made by the site; only its SHA-256 is stored here, so a copy of this
-- table opens nothing.
--
-- - The site tells the asker the same thing whether or not the name and
--   address matched, so `recovery_begin` is not a way to find out an
--   account's address. Only the two answers that say nothing about the
--   account differ: 'rate_limited' (ten asks an hour from one address, five
--   a day for one name) and 'quota'. Both are decided before the account is
--   looked up.
-- - Three recovery messages a day per account. A new link kills the older
--   ones.
-- - **Staff accounts cannot be recovered by email.** Whoever holds a staff
--   member's mailbox would hold their staff powers. Staff reset with the
--   engine's `account.ts reset-password`. The asker sees the same answer as
--   for a mismatch.
-- - A ban does not stop recovery, as it does not stop login: somebody who
--   cannot play is who needs the Message Centre.
-- - Finishing sets the password, kills every link the account has, and
--   clears the name's failed logins so the new password opens at once. The
--   website then signs the player in. Every other device is signed out,
--   because a session is tied to the password's salt.
--
-- Nothing the game server reads or writes changes, so there is no fleet
-- deploy. The `website` role goes from one hundred and fifteen functions to
-- one hundred and nineteen. reap() is replaced and granted again.

-- ---------------------------------------------------------------------------
-- tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "mail_send" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    -- the inviter, or the account being recovered
    "account_id" INTEGER NOT NULL,
    -- invites only: the link, and an HMAC of the address it went to
    "invite_id" INTEGER,
    "recipient_key" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mail_send_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mail_send_kind" CHECK ("kind" IN ('invite', 'recovery')),
    CONSTRAINT "mail_send_recipient_key" CHECK ("recipient_key" IS NULL OR "recipient_key" ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS "recovery_token" (
    "id" SERIAL NOT NULL,
    "account_id" INTEGER NOT NULL,
    "token_hash" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "recovery_token_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recovery_token_hash" CHECK ("token_hash" ~ '^[0-9a-f]{64}$')
);

-- Every ask, matched or not, for the two rate limits.
CREATE TABLE IF NOT EXISTS "recovery_attempt" (
    "id" SERIAL NOT NULL,
    "username" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recovery_attempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mail_send_created_at_idx" ON "mail_send"("created_at");
CREATE INDEX IF NOT EXISTS "mail_send_account_id_kind_created_at_idx" ON "mail_send"("account_id", "kind", "created_at");
CREATE INDEX IF NOT EXISTS "mail_send_recipient_key_created_at_idx" ON "mail_send"("recipient_key", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "recovery_token_token_hash_key" ON "recovery_token"("token_hash");
CREATE INDEX IF NOT EXISTS "recovery_token_account_id_idx" ON "recovery_token"("account_id");
CREATE INDEX IF NOT EXISTS "recovery_attempt_ip_created_at_idx" ON "recovery_attempt"("ip", "created_at");
CREATE INDEX IF NOT EXISTS "recovery_attempt_username_created_at_idx" ON "recovery_attempt"("username", "created_at");

ALTER TABLE "mail_send" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "recovery_token" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "recovery_attempt" ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- internal helper: NOT granted to website
-- ---------------------------------------------------------------------------

-- Is there room for one more message of this kind? The caller holds the
-- mail_send advisory lock, so two requests cannot both take the last place.
CREATE OR REPLACE FUNCTION accounts.mail_room(p_kind text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_day int; v_month int;
BEGIN
    SELECT count(*) FILTER (WHERE m.created_at > now() - interval '24 hours'),
           count(*) FILTER (WHERE m.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
      INTO v_day, v_month
      FROM public.mail_send m
     WHERE m.created_at > now() - interval '32 days';
    IF v_month >= 2900 THEN RETURN false; END IF;
    IF p_kind = 'invite' THEN RETURN v_day < 60; END IF;
    RETURN v_day < 90;
END; $$;

-- ---------------------------------------------------------------------------
-- invite mail
-- ---------------------------------------------------------------------------

-- 'ok' | 'invalid' | 'disabled' | 'too_many' | 'retry' (invite_create's words)
-- | 'mail_too_many' | 'recipient_recent' | 'quota'.
--
-- Makes the link with p_code, as invite_create does, and records the message
-- to p_recipient_key. On any answer but 'ok' nothing is written.
CREATE OR REPLACE FUNCTION accounts.invite_mail(p_username text, p_code text, p_recipient_key text)
RETURNS TABLE (result text, code text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    v_account_id int;
    v_sent int;
    v_created record;
BEGIN
    IF p_recipient_key IS NULL OR p_recipient_key !~ '^[0-9a-f]{64}$'
       OR p_code IS NULL OR p_code !~ '^[0-9A-HJKMNP-TV-Z]{16}$' THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    SELECT a.id INTO v_account_id FROM public.account a WHERE a.username = p_username;
    IF v_account_id IS NULL OR NOT accounts.invite_maker_ok(v_account_id) THEN
        RETURN QUERY SELECT 'disabled'::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('mail_send'));

    SELECT count(*) INTO v_sent FROM public.mail_send m
     WHERE m.account_id = v_account_id AND m.kind = 'invite'
       AND m.created_at > now() - interval '24 hours';
    IF v_sent >= 10 THEN
        RETURN QUERY SELECT 'mail_too_many'::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    IF EXISTS (SELECT 1 FROM public.mail_send m
                WHERE m.recipient_key = p_recipient_key AND m.kind = 'invite'
                  AND m.created_at > now() - interval '7 days') THEN
        RETURN QUERY SELECT 'recipient_recent'::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    IF NOT accounts.mail_room('invite') THEN
        RETURN QUERY SELECT 'quota'::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    SELECT * INTO v_created FROM accounts.invite_create(p_username, p_code);
    IF v_created.result <> 'ok' THEN
        RETURN QUERY SELECT v_created.result, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;

    INSERT INTO public.mail_send (kind, account_id, invite_id, recipient_key)
    SELECT 'invite', v_account_id, i.id, p_recipient_key
      FROM public.invite i WHERE i.code = p_code;

    RETURN QUERY SELECT 'ok'::text, v_created.code, v_created.expires_at;
END; $$;

-- ---------------------------------------------------------------------------
-- recovery
-- ---------------------------------------------------------------------------

-- 'ok' (with the address to send to) | 'no_match' | 'too_many' | 'staff'
-- | 'rate_limited' | 'quota'.
--
-- The site shows the first four the same way. p_email_normalized is the
-- register form's de-duplication key, so `Bob.Smith+rs@Gmail.com` finds an
-- account registered as `bobsmith@gmail.com`; the message goes to the
-- address as the player typed it at registration.
CREATE OR REPLACE FUNCTION accounts.recovery_begin(p_username text, p_email_normalized text,
                                                   p_token_hash text, p_ip text)
RETURNS TABLE (result text, email text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_ip int;
    v_name int;
    v_account record;
    v_sent int;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'recovery_begin: p_token_hash is not a SHA-256 in hex';
    END IF;

    SELECT count(*) INTO v_ip FROM public.recovery_attempt
     WHERE ip = coalesce(p_ip, '') AND created_at > now() - interval '1 hour';
    SELECT count(*) INTO v_name FROM public.recovery_attempt
     WHERE username = coalesce(p_username, '') AND created_at > now() - interval '24 hours';
    IF v_ip >= 10 OR v_name >= 5 THEN
        RETURN QUERY SELECT 'rate_limited'::text, NULL::text;
        RETURN;
    END IF;

    INSERT INTO public.recovery_attempt (username, ip)
    VALUES (coalesce(p_username, ''), coalesce(p_ip, ''));

    PERFORM pg_advisory_xact_lock(hashtext('mail_send'));

    IF NOT accounts.mail_room('recovery') THEN
        RETURN QUERY SELECT 'quota'::text, NULL::text;
        RETURN;
    END IF;

    SELECT a.id, a.email, a.staffmodlevel INTO v_account
      FROM public.account a
     WHERE a.username = p_username
       AND a.email_normalized = p_email_normalized
       AND coalesce(a.email, '') <> '';
    IF v_account.id IS NULL THEN
        RETURN QUERY SELECT 'no_match'::text, NULL::text;
        RETURN;
    END IF;

    IF v_account.staffmodlevel > 0 THEN
        RETURN QUERY SELECT 'staff'::text, NULL::text;
        RETURN;
    END IF;

    SELECT count(*) INTO v_sent FROM public.mail_send m
     WHERE m.account_id = v_account.id AND m.kind = 'recovery'
       AND m.created_at > now() - interval '24 hours';
    IF v_sent >= 3 THEN
        RETURN QUERY SELECT 'too_many'::text, NULL::text;
        RETURN;
    END IF;

    UPDATE public.recovery_token SET used_at = now()
     WHERE account_id = v_account.id AND used_at IS NULL;

    INSERT INTO public.recovery_token (account_id, token_hash, ip, expires_at)
    VALUES (v_account.id, p_token_hash, coalesce(p_ip, ''), now() + interval '30 minutes');

    INSERT INTO public.mail_send (kind, account_id) VALUES ('recovery', v_account.id);

    RETURN QUERY SELECT 'ok'::text, v_account.email::text;
END; $$;

-- 'ok' (with the account's name) | 'invalid'. For the page to say whose
-- password is being set, and to say "this link has run out" before the
-- player types one. A guess at 256 bits needs no rate limit.
CREATE OR REPLACE FUNCTION accounts.recovery_check(p_token_hash text)
RETURNS TABLE (result text, username text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT 'ok'::text, a.username::text
      FROM public.recovery_token t
      JOIN public.account a ON a.id = t.account_id
     WHERE t.token_hash = p_token_hash
       AND t.used_at IS NULL
       AND t.expires_at > now()
       AND a.staffmodlevel = 0
    UNION ALL
    SELECT 'invalid'::text, NULL::text
     WHERE NOT EXISTS (SELECT 1 FROM public.recovery_token t
                        JOIN public.account a ON a.id = t.account_id
                       WHERE t.token_hash = p_token_hash
                         AND t.used_at IS NULL
                         AND t.expires_at > now()
                         AND a.staffmodlevel = 0);
$$;

-- 'ok' (with the account's name) | 'invalid'.
CREATE OR REPLACE FUNCTION accounts.recovery_finish(p_token_hash text, p_new_hash text)
RETURNS TABLE (result text, username text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    v_token record;
    v_username text;
BEGIN
    IF p_new_hash IS NULL OR p_new_hash !~ '^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$' THEN
        RAISE EXCEPTION 'recovery_finish: p_new_hash is not a bcrypt hash';
    END IF;

    SELECT t.id, t.account_id, t.used_at, t.expires_at INTO v_token
      FROM public.recovery_token t
     WHERE t.token_hash = p_token_hash
       FOR UPDATE;

    IF v_token.id IS NULL OR v_token.used_at IS NOT NULL OR v_token.expires_at <= now() THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::text;
        RETURN;
    END IF;

    -- Promoted to staff after the link was sent: still no.
    UPDATE public.account SET password = p_new_hash
     WHERE id = v_token.account_id AND staffmodlevel = 0
    RETURNING account.username INTO v_username;
    IF v_username IS NULL THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::text;
        RETURN;
    END IF;

    UPDATE public.recovery_token SET used_at = now()
     WHERE account_id = v_token.account_id AND used_at IS NULL;

    DELETE FROM public.login_attempt WHERE username = v_username;

    RETURN QUERY SELECT 'ok'::text, v_username;
END; $$;

-- ---------------------------------------------------------------------------
-- retention
-- ---------------------------------------------------------------------------

-- Migration 6's reaper, same signature, its seven rules unchanged, plus three:
-- a day of recovery asks, recovery links a day after they ran out, and
-- messages once they are older than the month the allowance counts.
CREATE OR REPLACE FUNCTION accounts.reap() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_signups bigint; v_logins bigint; v_wealth bigint; v_input bigint; v_chat bigint;
        v_guesses bigint; v_links bigint; v_asks bigint; v_tokens bigint; v_mail bigint;
BEGIN
    DELETE FROM public.signup_attempt WHERE created_at < now() - interval '24 hours';
    GET DIAGNOSTICS v_signups = ROW_COUNT;

    DELETE FROM public.login_attempt WHERE created_at < now() - interval '1 hour';
    GET DIAGNOSTICS v_logins = ROW_COUNT;

    -- Wealth events are adjudication material for a live report, not history.
    DELETE FROM public.session_wealth WHERE timestamp < now() - interval '7 days';
    GET DIAGNOSTICS v_wealth = ROW_COUNT;

    DELETE FROM public.report_input ri
     WHERE CASE WHEN EXISTS (SELECT 1 FROM public.report r WHERE r.uuid = ri.report_uuid)
                THEN NOT EXISTS (SELECT 1 FROM public.report r
                                  WHERE r.uuid = ri.report_uuid
                                    AND r.timestamp > now() - interval '30 days'
                                    AND r.resolution IS DISTINCT FROM 'dismissed')
                ELSE ri.flushed_at < now() - interval '30 days'
           END;
    GET DIAGNOSTICS v_input = ROW_COUNT;

    DELETE FROM public.report_chat rc
     WHERE CASE WHEN EXISTS (SELECT 1 FROM public.report r WHERE r.uuid = rc.report_uuid)
                THEN NOT EXISTS (SELECT 1 FROM public.report r
                                  WHERE r.uuid = rc.report_uuid
                                    AND r.timestamp > now() - interval '30 days'
                                    AND r.resolution IS DISTINCT FROM 'dismissed')
                ELSE rc.at < now() - interval '30 days'
           END;
    GET DIAGNOSTICS v_chat = ROW_COUNT;

    DELETE FROM public.invite_attempt WHERE created_at < now() - interval '1 hour';
    GET DIAGNOSTICS v_guesses = ROW_COUNT;

    DELETE FROM public.invite
     WHERE claimed_at IS NULL
       AND expires_at < now() - interval '90 days';
    GET DIAGNOSTICS v_links = ROW_COUNT;

    DELETE FROM public.recovery_attempt WHERE created_at < now() - interval '24 hours';
    GET DIAGNOSTICS v_asks = ROW_COUNT;

    DELETE FROM public.recovery_token WHERE expires_at < now() - interval '24 hours';
    GET DIAGNOSTICS v_tokens = ROW_COUNT;

    DELETE FROM public.mail_send WHERE created_at < now() - interval '32 days';
    GET DIAGNOSTICS v_mail = ROW_COUNT;

    RETURN v_signups + v_logins + v_wealth + v_input + v_chat + v_guesses + v_links
         + v_asks + v_tokens + v_mail;
END; $$;

-- ---------------------------------------------------------------------------
-- grants
-- ---------------------------------------------------------------------------
--
-- mail_room is granted to nobody. No privilege of any kind on the three new
-- tables.

REVOKE ALL ON FUNCTION accounts.mail_room(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.invite_mail(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.recovery_begin(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.recovery_check(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.recovery_finish(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION accounts.reap() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION accounts.invite_mail(text, text, text) TO website;
GRANT EXECUTE ON FUNCTION accounts.recovery_begin(text, text, text, text) TO website;
GRANT EXECUTE ON FUNCTION accounts.recovery_check(text) TO website;
GRANT EXECUTE ON FUNCTION accounts.recovery_finish(text, text) TO website;
GRANT EXECUTE ON FUNCTION accounts.reap() TO website;

-- rollback:
--
-- Applied in one transaction. Sent-mail history and unused recovery links go
-- with the tables; neither is worth keeping.
--
-- DROP FUNCTION IF EXISTS accounts.recovery_finish(text, text);
-- DROP FUNCTION IF EXISTS accounts.recovery_check(text);
-- DROP FUNCTION IF EXISTS accounts.recovery_begin(text, text, text, text);
-- DROP FUNCTION IF EXISTS accounts.invite_mail(text, text, text);
-- DROP FUNCTION IF EXISTS accounts.mail_room(text);
-- DROP TABLE IF EXISTS "recovery_attempt";
-- DROP TABLE IF EXISTS "recovery_token";
-- DROP TABLE IF EXISTS "mail_send";
--
-- -- then migration 6's reaper, restored: copy its CREATE OR REPLACE FUNCTION
-- -- accounts.reap() from 006_invites/migration.sql, then
-- REVOKE ALL ON FUNCTION accounts.reap() FROM PUBLIC;
-- GRANT EXECUTE ON FUNCTION accounts.reap() TO website;
