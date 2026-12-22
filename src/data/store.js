// store.js
// The single translation layer between Supabase rows and what the UI expects.
//
// The UI works with this shape per group:
//   { id, name, type, people: [name strings], expenses: [...], settlements: [...] }
//
// The DB stores expenses.paid_by as a group_members UUID, not a name string.
// This file converts in both directions so the rest of the UI never has to
// know about UUIDs.
//
// Offline write support (added in v2):
//   - After every successful fetchAll the assembled groups are saved to
//     localStorage as a "snapshot" so the app shows last-known data instantly
//     on next open, even if offline.
//   - Expense add/edit/delete and settlement add/delete are "offline-capable":
//     they apply the change to in-memory state immediately (optimistic UI),
//     try Supabase, and if that fails because of a network error they put the
//     operation in a persistent "outbox" queue instead of rolling back.
//   - When the device comes back online the outbox is flushed in order.
//   - Group creation/rename/delete and adding/removing people are online-only.
//
// "How to pay me" notes (db/21):
//   - Each person's free-text payment note lives in its OWN `payment_notes`
//     table, not on `profiles` any more. It moved because reads of `profiles`
//     are granted by a policy that only checks that a `connections` row EXISTS
//     — it never looks at `status` — so a PENDING (or even DECLINED) request
//     granted read access. `payment_notes` is readable only by yourself or by
//     someone you have an ACCEPTED connection with.
//   - The owner deploys this app BEFORE running db/21, so the read below works
//     in both states: it queries `payment_notes` first and falls back to the
//     old `profiles.payment_note` column while the new table is still missing.
//
// Deletion audit (db/23):
//   - Deleting an expense or settlement is a hard delete, so it used to leave
//     no trace at all while moving everyone's balances. `deleteExpense` now
//     snapshots the row and, ONLY when the server delete actually succeeds,
//     appends a row to `expense_deletions`. That insert can never fail the
//     delete — see logDeletion.
//   - `fetchAll` reads the log back in one query for all groups and attaches it
//     to each group as `_deletions`. Before db/23 is run the table is missing,
//     the query errors, and every group simply gets an empty array.
//
// Record attribution (db/24):
//   - Every expense and settlement now records WHO entered it, in `created_by`.
//     Every insert path goes through `insertAttributed`, which retries without
//     the column if db/24 has not been run yet — the owner may deploy this build
//     first, and a missing column must never stop somebody recording a cost.
//   - Reads carry it back as `createdBy` (the uuid) and `createdByName` (the
//     name, resolved through the same profilesMap the member names come from).
//     Both are null when we do not know, and the UI shows nothing rather than
//     guessing an author.
//   - `created_by` is set on INSERT only. An edit leaves it alone, so the record
//     keeps naming whoever actually entered it.
//
// Usage:
//   const { groups, activeGroupId, loading, error, online, pendingCount, actions }
//     = useExpenseStore(userId, profile);

import { useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '../supabaseClient.js';
import {
  loadSnapshot, saveSnapshot,
  loadOutbox,   saveOutbox,
  enqueue,      dequeue,
  applyOpToGroups,
  isNetworkError, isUniqueViolation,
} from './offline.js';
import { reportSetupError, genericSaveFailure } from './errors.js';

// ─── helpers ────────────────────────────────────────────────────────────────

// Shown when the scan-receipt Edge Function looks like it hasn't been deployed.
// How a failed fetch retries. The first few are fast, because the usual cause
// is a network that is still waking up — on iOS a backgrounded PWA is resumed
// onto a radio that needs a second or two. After that it slows to a heartbeat
// and KEEPS GOING: the alternative is giving up while the user is still sitting
// there looking at stale figures, which is what happened before.
const FAST_RETRIES  = 4;       // 2s, 4s, 8s, 16s
const SLOW_RETRY_MS = 60_000;  // then once a minute, while online and stale

// A token that is VALID but momentarily unusable, rather than a real failure.
//
// PGRST303 "JWT issued at future" means PostgREST thinks the token's `iat` is
// ahead of its own clock. Observed in production on a machine whose clock was
// verified to match Supabase's to the second — so this is not the user's device
// being wrong. It is sub-second skew BETWEEN Supabase's own services: the token
// was minted by the auth service and used by the API a few milliseconds later,
// and PostgREST checks `iat` with no tolerance at all. The stack showed it
// firing during _emitInitialSession, i.e. on a token that was brand new.
//
// It heals itself within a second or two, so the right response is to retry
// quietly, exactly as for a network blip. Treating it as a hard error put a
// dead-end message on screen for a condition that would have fixed itself
// before the user finished reading it.
//
// PGRST301 (expired/invalid JWT) is deliberately NOT included: that needs a
// token refresh, which auth-js performs on its own, and retrying the same query
// in a loop would neither help nor say anything useful.
function isTransientTokenError(err) {
  return err?.code === 'PGRST303'
      || /issued at future/i.test(String(err?.message ?? ''));
}

const NOT_DEPLOYED_MSG =
  "Scanning isn't set up yet — the scan function may need to be deployed.";

// Decide whether an error string smells like a missing/undeployed function
// rather than a real scanning problem (so we can show the friendly hint above).
function looksUndeployed(message) {
  const m = (message || '').toLowerCase();
  // Only treat genuine "couldn't reach the function" signatures as undeployed.
  // We deliberately do NOT match bare "not found"/"404", because a real error
  // FROM a deployed function (e.g. Gemini "model ... is not found") contains
  // those words and must show its true detail, not a misleading "deploy" hint.
  return (
    m.includes('failed to send a request to the edge function') ||
    m.includes('function not found') ||      // the Edge Function itself is missing
    m.includes('failed to fetch') ||         // browser network error
    m.includes('networkerror') ||
    m.includes('network error') ||
    m.includes('load failed')                // Safari offline
  );
}

// Build a display name for a group_members row.
// Real member (user_id set): look up the profiles map → display_name.
// Ghost member: use ghost_name directly.
function memberDisplayName(member, profilesMap) {
  if (member.user_id) {
    return profilesMap[member.user_id] || 'Unknown';
  }
  return member.ghost_name || 'Unknown';
}

// If a groups insert/update fails because the `currency` column doesn't exist
// yet (db/06_add_group_currency.sql hasn't been run), return a friendly,
// plain-language instruction. Otherwise return null so the caller shows its
// normal error. Postgres reports a missing column with code 42703 and a
// message like: column "currency" of relation "groups" does not exist.
function currencySetupMessage(dbError) {
  if (!dbError) return null;
  const msg = (dbError.message || '').toLowerCase();
  const looksLikeMissingColumn =
    dbError.code === '42703' ||
    (msg.includes('currency') && msg.includes('column')) ||
    (msg.includes('currency') && msg.includes('does not exist'));
  if (looksLikeMissingColumn) {
    return reportSetupError({
      userMessage: genericSaveFailure("this group's currency"),
      devHint: "groups.currency is missing — run db/06_add_group_currency.sql.",
      error: dbError,
    });
  }
  return null;
}

// If saving a CUSTOM-split expense fails because db/07_custom_split.sql hasn't
// been run yet, return a friendly instruction. Two things can go wrong before
// that script runs:
//   1. split_mode = 'custom' is rejected by the old check constraint
//      (Postgres code 23514 "check_violation", message mentions
//      split_mode_check / "violates check").
//   2. The split_detail column doesn't exist yet (code 42703, message
//      mentions split_detail / "does not exist").
// Otherwise return null so the caller shows its normal error.
function customSplitSetupMessage(dbError) {
  if (!dbError) return null;
  const msg = (dbError.message || '').toLowerCase();
  const looksLikeCustomSplit =
    dbError.code === '23514' ||                       // check constraint violation
    dbError.code === '42703' ||                       // undefined column
    msg.includes('split_detail') ||
    msg.includes('split_mode_check') ||
    msg.includes('violates check');
  if (looksLikeCustomSplit) {
    return reportSetupError({
      userMessage: genericSaveFailure('this custom split'),
      devHint: 'custom split rejected — run db/07_custom_split.sql.',
      error: dbError,
    });
  }
  return null;
}

// Marks a delete that the database refused, or that had nothing to delete.
// Its own code so offlineWrite can show the message as-is: these are sentences
// written for the user, not Postgres errors needing a "Could not save:" prefix.
// Deliberately NOT shaped like a network error — a network error gets queued in
// the outbox and retried, and retrying a refusal forever would be pointless.
const DELETE_REFUSED_CODE = 'SPLITAB_DELETE_REFUSED';

// Write one row to the append-only `expense_deletions` audit log (db/23).
//
// This helper NEVER throws and never surfaces an error to the user. Losing an
// audit row is bad; leaving someone unable to delete — or throwing halfway
// through a delete that already succeeded — is worse. Both failure shapes are
// covered: PostgREST reports a missing table (db/23 not run) by RETURNING
// { error }, while a dropped connection makes the fetch THROW.
//
// `row` is already in DB column names: { group_id, kind, item_id, description,
// amount, payer_name, deleted_by, deleted_by_name }. `deleted_at` defaults to
// now() server-side.
async function logDeletion(row) {
  try {
    const { error } = await supabase.from('expense_deletions').insert(row);
    if (error) {
      // Most likely db/23 hasn't been run yet, so the table doesn't exist.
      console.warn('[store] deletion not logged:', error.message);
    }
  } catch (e) {
    // Offline, or the request never left the device — a thrown fetch, not an
    // { error } result. Same outcome: carry on without the audit row.
    console.warn('[store] deletion not logged:', e?.message ?? e);
  }
}

// Does this error mean the `created_by` column (db/24) is not there yet?
//
// The owner may deploy this build BEFORE running db/24, so every write that
// names the column has to survive its absence. Two different shapes arrive
// depending on where the column was named, and BOTH have to be caught or the
// fallback below never fires:
//   PGRST204 — "Could not find the 'created_by' column of 'expenses' in the
//              schema cache"   (PostgREST rejects the INSERT body itself)
//   42703    — "column settlements.created_by does not exist"   (Postgres)
// Same graceful-degradation rule as avatar_url (db/08) and payment_note (db/20).
function isMissingCreatedBy(dbError) {
  if (!dbError) return false;
  const msg = (dbError.message || '').toLowerCase();
  return dbError.code === 'PGRST204'
      || dbError.code === '42703'
      || msg.includes('created_by');
}

// Insert an expense or settlement WITH its `created_by` attribution (db/24),
// falling back to an insert without it when the column is missing.
//
// ONE ladder, shared by every insert path — upsertExpense, importExpenses,
// recordSettlement and the outbox flush — for a single reason: a missing column
// must NEVER be why somebody cannot record what they spent. The attribution is
// worth having, but it is worth strictly less than the record itself.
//   1. insert WITH created_by   (db/24 run — the row says who entered it)
//   2. insert WITHOUT it        (db/24 not run — the row is simply unattributed,
//                                exactly what an older build already produced)
// Accepts a single row or an array (the CSV import inserts in bulk).
//
// Only rung 1's { error } is inspected; a THROWN fetch (offline) propagates
// untouched so offlineWrite still queues the write in the outbox as before.
async function insertAttributed(table, rowOrRows) {
  const attributed = await supabase.from(table).insert(rowOrRows);
  if (!attributed.error || !isMissingCreatedBy(attributed.error)) return attributed;

  // eslint-disable-next-line no-unused-vars
  const strip = ({ created_by, ...rest }) => rest;
  const plain = Array.isArray(rowOrRows) ? rowOrRows.map(strip) : strip(rowOrRows);
  return supabase.from(table).insert(plain);
}

// ─── main hook ──────────────────────────────────────────────────────────────

export function useExpenseStore(userId, profile) {
  // ── Synchronously hydrate from snapshot so the UI is not blank on open ─────
  // We use the lazy-initializer form of useState (pass a function) so
  // localStorage is only read ONCE — on the very first render — not on every
  // re-render. This is safe: userId is stable once the auth layer resolves.
  const [groups, setGroups] = useState(() => {
    const snap = userId ? loadSnapshot(userId) : null;
    return snap?.groups || [];
  });
  const [activeGroupId, setActiveGroupId] = useState(() => {
    const snap = userId ? loadSnapshot(userId) : null;
    return snap?.activeGroupId || null;
  });

  // If we have a snapshot we can show the UI immediately; still fetch to refresh.
  // If we have no snapshot, show the spinner until the first fetch completes.
  const [loading, setLoading]         = useState(() => {
    const snap = userId ? loadSnapshot(userId) : null;
    return !snap || !snap.groups || snap.groups.length === 0;
  });
  const [error, setError]             = useState(null);

  // TRUE when what's on screen came from the cached snapshot rather than a
  // completed fetch — i.e. the watchdog fired, or the network failed and we kept
  // the last-known data.
  //
  // Falling back to cache is the right call (better than an endless spinner),
  // but doing it SILENTLY is not: one device showed four groups while another
  // showed five, with nothing to say which was current. Stale data presented as
  // live is worse than an obvious wait, because the user acts on it.
  const [stale, setStale]             = useState(false);

  // ── Offline / outbox state ─────────────────────────────────────────────────
  const [online, setOnline]           = useState(navigator.onLine);

  // We hold the outbox in a ref (not state) so mutations inside async callbacks
  // always see the current version without needing a state setter round-trip.
  // pendingCount is derived state exposed to the UI.
  const outboxRef                     = useRef(userId ? loadOutbox(userId) : []);
  const [pendingCount, setPendingCount] = useState(outboxRef.current.length);

  // isFlushing prevents two concurrent flush attempts.
  const isFlushingRef = useRef(false);

  // Keep a stable ref so realtime callbacks always call the latest fetch.
  const fetchRef = useRef(null);

  // { [merchantToken]: category } — the user's own learned categories (db/19).
  // A ref rather than state: it is read while categorising and written when a
  // correction is saved, but changing it should not re-render the whole app.
  // Exposed through `categoryOverrides` below for the UI to consult.
  const categoryOverridesRef = useRef({});
  const [categoryOverrides, setCategoryOverrides] = useState({});

  // Watchdog timer: a backgrounded PWA can resume with a stale auth token whose
  // refresh stalls, leaving a query pending forever and the spinner stuck. This
  // guarantees loading is always cleared so the user at least sees cached data.
  const watchdogRef = useRef(null);

  // The realtime channel, kept in a ref so we can tear it down and rebuild it
  // when the app resumes from the background (the live socket dies while suspended).
  const channelRef = useRef(null);

  // Scheduled auto-retry after a failed or hung fetch. Refs, not state: a
  // re-render must never reschedule. A failed first load used to be TERMINAL —
  // `stale` is only cleared by a COMPLETED fetchAll, and on iOS reopening a
  // backgrounded PWA IS the page load, so the resume listener below has already
  // fired by the time that first fetch fails. There was no second chance.
  const retryTimerRef   = useRef(null);
  const retryAttemptRef = useRef(0);

  const scheduleRetry = useCallback(() => {
    if (!navigator.onLine) return;              // genuinely offline: the 'online' listener owns recovery
    if (outboxRef.current.length > 0) return;   // don't stomp optimistic rows; flushOutbox refetches itself

    // KEEP TRYING. This used to stop dead after 4 attempts (~30 seconds), and
    // `retryAttemptRef` is only reset on SUCCESS — so once those four were
    // spent, the retry chain was finished for the life of the page. Anyone who
    // opened the app during a bad thirty seconds was left on the "showing saved
    // data" banner indefinitely, with no way back except tapping Refresh or
    // backgrounding and reopening. Reported from a real iPhone as "the app does
    // not refresh from server", and that is exactly what it did: it tried for
    // half a minute and then stopped forever while the user sat looking at it.
    //
    // A recovery that gives up is not a recovery. So the fast burst stays — it
    // catches the common case, a waking radio, within seconds — and after that
    // it settles into a slow heartbeat rather than stopping. One request a
    // minute, only while something is actually wrong, which is a rounding error
    // against a fetch that already failed.
    const n     = retryAttemptRef.current;
    const delay = n < FAST_RETRIES
      ? 2000 * Math.pow(2, n)        // 2s, 4s, 8s, 16s — the waking-network case
      : SLOW_RETRY_MS;               // then once a minute, indefinitely
    retryAttemptRef.current = n + 1;

    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      fetchRef.current?.();
    }, delay);
  }, []);

  // Helper: update outbox ref + localStorage + pendingCount in one shot.
  const commitOutbox = useCallback((newOutbox) => {
    outboxRef.current = newOutbox;
    if (userId) saveOutbox(userId, newOutbox);
    setPendingCount(newOutbox.length);
  }, [userId]);

  // ── fetch ──────────────────────────────────────────────────────────────────
  // Loads ALL groups the user can see (RLS scopes this to their own groups),
  // then for each group loads members and expenses in parallel.
  const fetchAll = useCallback(async () => {
    if (!userId) return;
    // Any retry still pending is now redundant — this fetch supersedes it.
    // Without this, two chains could run side by side and double the traffic.
    if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null; }

    // Watchdog: if a query stalls (stale token after resume, dead socket, etc.)
    // never let the spinner hang — force loading off after 12s. Cached snapshot
    // data stays on screen; a later successful fetch reconciles it.
    if (watchdogRef.current) clearTimeout(watchdogRef.current);
    // Firing means the fetch never finished, so whatever is on screen is the
    // cached snapshot — mark it stale so the UI can say so.
    // A HUNG query never reaches the catch below, so retry from here too.
    watchdogRef.current = setTimeout(() => { setLoading(false); setStale(true); scheduleRetry(); }, 12000);

    try {
      setError(null);

      // 1. Load all accessible groups (RLS returns only permitted rows).
      //    We select '*' (every column) on purpose: the per-group `currency`
      //    column is added by db/06_add_group_currency.sql. Selecting '*' means
      //    the app keeps working even BEFORE that script is run — the column is
      //    simply absent and we fall back to 'USD' when we assemble each group.
      const { data: rawGroups, error: gErr } = await supabase
        .from('groups')
        .select('*')
        .order('created_at', { ascending: true });

      if (gErr) throw gErr;

      if (!rawGroups || rawGroups.length === 0) {
        setGroups([]);
        setActiveGroupId(null);
        setLoading(false);
        // This IS a completed fetch — the answer is simply "no groups". Without
        // these two lines a user with no groups stayed pinned on the stale
        // banner forever, because `stale` is otherwise only cleared on the
        // assembled-groups success path far below.
        setStale(false);
        retryAttemptRef.current = 0;
        saveSnapshot(userId, [], null);
        return;
      }

      const groupIds = rawGroups.map(g => g.id);

      // 2. Members, expenses and settlements IN PARALLEL.
      //
      // These three only need `groupIds`, so nothing forces them to wait for
      // each other. They used to be awaited one at a time, which made the
      // dashboard cost five round trips in series before it could render —
      // every one of them paying full network latency. Running them together
      // turns five sequential trips into three stages (groups → these three →
      // profiles), which is the single cheapest speed-up available here.
      //
      // Promise.all rejects on the first failure, matching the previous
      // behaviour where any query error aborted the whole fetch.
      const [membersRes, expensesRes, settlementsRes, deletionsRes] = await Promise.all([
        // `created_at` lets the Activity timeline show "X joined". Existing
        // column — no schema change needed.
        supabase
          .from('group_members')
          .select('id, group_id, user_id, ghost_name, created_at')
          .in('group_id', groupIds),

        // select('*') on purpose: `split_detail` arrives with db/07, so reads
        // keep working before that script is run. `created_by` (db/24) rides in
        // on the same '*' the moment the column exists — nothing to add here,
        // and nothing to break while it does not.
        supabase
          .from('expenses')
          .select('*')
          .in('group_id', groupIds)
          .order('date', { ascending: false }),

        // Settlements name their columns explicitly, so `created_by` (db/24)
        // needs the same two-rung ladder as the profiles/avatar read above:
        //   1. with created_by  (db/24 run)
        //   2. without it       (db/24 not run — PostgREST errors on the unknown
        //                        column, and a read that fails must degrade to
        //                        "no attribution", never to an empty app)
        // A THROWN failure (offline) is left to propagate exactly as the single
        // query did before, so Promise.all still rejects and the outer catch
        // keeps the cached snapshot on screen.
        (async () => {
          const BASE = 'id, group_id, from_member, to_member, amount, date, note, created_at';
          const withCreator = await supabase
            .from('settlements')
            .select(`${BASE}, created_by`)
            .in('group_id', groupIds)
            .order('date', { ascending: false });
          if (!withCreator.error) return withCreator;
          return supabase
            .from('settlements')
            .select(BASE)
            .in('group_id', groupIds)
            .order('date', { ascending: false });
        })(),

        // The deletion audit log (db/23). ONE query for every group, not one
        // per group. Wrapped in its own try/catch because this is the only
        // query here that is allowed to fail harmlessly: until the owner runs
        // db/23 the table does not exist, and Promise.all would otherwise let a
        // THROWN failure take down an entire fetch that is fine in every other
        // respect. A returned { error } is handled below.
        (async () => {
          try {
            return await supabase
              .from('expense_deletions')
              .select('id, group_id, kind, item_id, description, amount, payer_name, deleted_by, deleted_by_name, deleted_at')
              .in('group_id', groupIds)
              .order('deleted_at', { ascending: false });
          } catch (delErr) {
            return { data: null, error: delErr };
          }
        })(),
      ]);

      const { data: rawMembers, error: mErr }      = membersRes;
      const { data: rawExpenses, error: eErr }     = expensesRes;
      const { data: rawSettlements, error: sErr }  = settlementsRes;

      if (mErr) throw mErr;
      if (eErr) throw eErr;
      if (sErr) throw sErr;

      // Deletions deliberately do NOT throw, unlike the three above. Until the
      // owner runs db/23 the table does not exist and this query errors on
      // every single fetch; that must degrade to "no deletions recorded", never
      // to an empty app. Same graceful-degradation rule as the avatar and
      // payment-note reads further down.
      const rawDeletions = deletionsRes?.error ? [] : (deletionsRes?.data || []);

      // 3. Collect real user_ids (excluding the current user whose profile we
      //    already have) so we can fetch their display names from profiles.
      const otherUserIds = [
        ...new Set(
          (rawMembers || [])
            .filter(m => m.user_id && m.user_id !== userId)
            .map(m => m.user_id)
        ),
      ];

      // Start with the current user in the map so we don't need a separate query.
      const profilesMap = { [userId]: profile?.display_name || 'Me' };

      // Parallel map: user_id → avatar_url (their profile photo). We seed it
      // with the CURRENT user's own avatar from the `profile` arg so their own
      // member row shows their photo too. profile.avatar_url is undefined until
      // db/08 is run — that's fine, it just stays empty and Avatar shows initials.
      const avatarMap = { [userId]: profile?.avatar_url || null };

      // Parallel map: user_id → their free-text "how to pay me" note (a UPI id,
      // a Venmo handle, "cash is fine"…). Filled in by the payment_notes query
      // further below — NOT from the `profile` arg any more, because db/21
      // drops profiles.payment_note. Anyone without a note stays absent and
      // nothing is displayed for them.
      const paymentNoteMap = {};
      // Structured UPI ids (db/29), kept as a SEPARATE map rather than turning
      // paymentNoteMap's values into objects. Changing that map's shape would
      // mean touching every consumer of `_memberPaymentNotes` for no benefit;
      // a parallel map keyed the same way costs one line and breaks nothing.
      const paymentUpiMap = {};

      if (otherUserIds.length > 0) {
        // We want avatar_url too, but that column only exists after db/08 has
        // been run. Asking for a column that doesn't exist makes PostgREST
        // error and would break the WHOLE fetch, so we walk a ladder — most
        // complete query first, falling back one rung at a time:
        //   1. id, display_name, avatar_url  (db/08 run)
        //   2. id, display_name              (db/08 not run)
        // Only the LAST rung is allowed to throw. Names therefore keep working
        // in every case; photos simply fall back to initials.
        //
        // payment_note is deliberately NOT requested here any more: db/21 moves
        // it to its own table and DROPS the column, so asking for it would
        // start erroring the moment the owner runs that migration — and this
        // ladder would then silently downgrade everyone to name-only.
        let otherProfiles = null;
        const withAvatar = await supabase
          .from('profiles')
          .select('id, display_name, avatar_url')
          .in('id', otherUserIds);

        if (!withAvatar.error) {
          otherProfiles = withAvatar.data;
        } else {
          // Most likely the avatar_url column doesn't exist yet (db/08 not
          // run). Fall back to the original name-only query so reads never break.
          const nameOnly = await supabase
            .from('profiles')
            .select('id, display_name')
            .in('id', otherUserIds);
          if (nameOnly.error) throw nameOnly.error;
          otherProfiles = nameOnly.data;
        }

        (otherProfiles || []).forEach(p => {
          profilesMap[p.id] = p.display_name;
          // avatar_url is undefined before db/08 → store null (Avatar shows initials).
          avatarMap[p.id] = p.avatar_url || null;
        });
      }

      // ── "How to pay me" notes (db/21) ──────────────────────────────────────
      // ONE query for EVERY user id we care about, including the signed-in
      // user's own. Their own note matters as much as anyone else's: a settle-up
      // suggestion can name them as the PAYEE, and App.jsx reads notes[myName]
      // for the nudge that offers it. It used to be seeded from
      // `profile.payment_note`, which stops existing once db/21 drops that
      // column — hence the id goes in this list instead.
      //
      // Two rungs, same shape as the profiles ladder above, because the owner
      // deploys the app BEFORE running the migration:
      //   1. payment_notes           (db/21 run — profiles.payment_note is gone)
      //   2. profiles.payment_note   (db/21 not run yet — the table is missing)
      // NEITHER rung may throw. A missing table or a missing column here must
      // never take down an otherwise-good fetch: if both fail, the map is left
      // empty and notes are simply not displayed.
      const noteUserIds = [userId, ...otherUserIds];

      // `select('*')`, NOT an explicit column list. Naming `upi_id` (db/29)
      // explicitly would make the whole query fail with a 400 on any project
      // where that migration has not been run — PostgREST rejects the request
      // for one unknown column — and the code would then fall through to the
      // legacy rung below and quietly stop showing ANY payment notes. A
      // wildcard returns whatever columns exist, so a missing one is simply
      // absent rather than fatal.
      const notesRes = await supabase
        .from('payment_notes')
        .select('*')
        .in('user_id', noteUserIds);

      if (!notesRes.error) {
        (notesRes.data || []).forEach(r => {
          paymentNoteMap[r.user_id] = r.note || null;
          // Undefined (column absent) and null (column present, not set) both
          // normalise to null, so "no UPI id" is one value downstream.
          paymentUpiMap[r.user_id] = r.upi_id || null;
        });
      } else {
        // Most likely the payment_notes table doesn't exist yet (db/21 not
        // run). Read the old column the pre-db/21 way so notes keep displaying
        // on an un-migrated database.
        const legacyNotes = await supabase
          .from('profiles')
          .select('id, payment_note')
          .in('id', noteUserIds);

        if (!legacyNotes.error) {
          (legacyNotes.data || []).forEach(p => {
            paymentNoteMap[p.id] = p.payment_note || null;
          });
        }
        // If that failed too (neither db/20 nor db/21 applied, or we're
        // offline), we deliberately do nothing: an empty map means no notes are
        // shown, which is exactly the pre-db/20 behaviour. No throw.
      }

      // 4. Assemble the UI shape for each group.
      //
      //    Per group we build two maps:
      //      nameToMemberId : display-name string → group_members.id (for writes)
      //      memberIdToName : group_members.id    → display-name string (for reads)
      //
      //    These maps are attached to each group object so mutation helpers
      //    below can use them without a separate lookup.

      const assembled = rawGroups.map(g => {
        const members = (rawMembers || []).filter(m => m.group_id === g.id);

        const nameToMemberId = {};
        const memberIdToName = {};

        members.forEach(m => {
          const displayName = memberDisplayName(m, profilesMap);
          nameToMemberId[displayName] = m.id;
          memberIdToName[m.id] = displayName;
        });

        const people = members.map(m => memberDisplayName(m, profilesMap));

        // Map expense DB rows → UI expense shape.
        const expenses = (rawExpenses || [])
          .filter(e => e.group_id === g.id)
          .map(e => {
            // Base UI expense (same fields as before).
            const ui = {
              id:        e.id,
              name:      e.name,
              amount:    Number(e.amount),
              date:      e.date,           // already 'YYYY-MM-DD'
              category:  e.category,
              paidBy:    memberIdToName[e.paid_by] || 'Unknown',
              splitMode: e.split_mode,     // DB uses snake_case; UI uses camelCase
              note:      e.note || '',
              // What was ACTUALLY paid, when it was not the group's currency
              // (db/28). All three are null together, and null means "this is
              // already in the group's currency" — so an expense entered
              // normally is indistinguishable from one recorded before db/28,
              // which is exactly right.
              //
              // `amount` above is untouched and still the group-currency value.
              // These are for DISPLAY and for editing the expense again; no
              // balance, settle-up or insight reads them.
              originalAmount:   e.original_amount == null ? null : Number(e.original_amount),
              originalCurrency: e.original_currency || null,
              fxRate:           e.fx_rate == null ? null : Number(e.fx_rate),
              // When the expense was recorded — feeds the Activity timeline and
              // the "N new" home badge. Existing column, no schema change.
              createdAt: e.created_at,
              // WHO recorded it (db/24). Undefined before that migration runs,
              // and null on every row written before it — normalised to null so
              // "we do not know" is always one value.
              createdBy:     e.created_by || null,
              // The same person as a NAME, because the UI cannot show a uuid. A
              // creator is always a member of this group, so profilesMap (built
              // for exactly these members above) already holds the answer. An id
              // we cannot resolve stays null: rendering nothing is honest,
              // inventing a name is not.
              createdByName: (e.created_by && profilesMap[e.created_by]) || null,
            };

            // Custom split: the DB stores split_detail as { member_id: amount }.
            // The rest of the UI works with display NAMES, not member ids, so we
            // translate the keys here using this group's id→name map. The result
            // is a plain { name: amount } object the balance math can read.
            // (Absent/null split_detail → we attach nothing, so non-custom
            // expenses are completely unaffected.)
            if (e.split_detail && typeof e.split_detail === 'object') {
              const splitDetail = {};
              Object.entries(e.split_detail).forEach(([memberId, amt]) => {
                const name = memberIdToName[memberId];
                if (name) splitDetail[name] = Number(amt);
              });
              ui.splitDetail = splitDetail;
            }

            // Participants: WHO this expense is split among, frozen when the
            // expense was created. The DB stores `participants` as an array of
            // group_members ids (added by db/10). We translate those ids into
            // display NAMES here, dropping any id that's no longer a member
            // (someone removed from the group). If the column is missing/null/
            // empty (pre-db-10 expenses, or before db/10 is run), we fall back
            // to the group's full member list so old expenses behave exactly as
            // they did before — split among everyone currently in the group.
            if (Array.isArray(e.participants) && e.participants.length > 0) {
              const partNames = e.participants
                .map(memberId => memberIdToName[memberId])
                .filter(Boolean);
              // If, after filtering out departed members, nobody is left, fall
              // back to all people (never leave an expense with zero participants).
              ui.participants = partNames.length > 0 ? partNames : [...people];
            } else {
              ui.participants = [...people];
            }

            return ui;
          });

        // Map settlement DB rows → a settlement-flavoured expense shape that
        // the UI already knows how to render (type:'settlement').
        const settlements = (rawSettlements || [])
          .filter(s => s.group_id === g.id)
          .map(s => ({
            id:        s.id,
            type:      'settlement',
            date:      s.date,
            name:      `Settlement: ${memberIdToName[s.from_member] || '?'} paid ${memberIdToName[s.to_member] || '?'}`,
            amount:    Number(s.amount),
            category:  'Other',
            paidBy:    memberIdToName[s.from_member] || 'Unknown',
            splitMode: 'full',
            note:      s.note || '',
            // When the settlement was recorded — feeds the Activity timeline and
            // the "N new" home badge.
            createdAt: s.created_at,
            // WHO recorded it (db/24), and that person's name. Same rules as on
            // an expense above: null when the column is absent, null on rows
            // written before db/24, and null for an id we cannot resolve.
            // This is the attribution that matters most — a payment someone else
            // entered on your behalf is the one people query.
            createdBy:     s.created_by || null,
            createdByName: (s.created_by && profilesMap[s.created_by]) || null,
            // Keep raw IDs so we can delete from the correct table.
            _settlementId: s.id,
            // Plain from/to display names so the settle-up math can treat a
            // settlement as a pure transfer (from -> to) for any group size.
            _settleFrom: memberIdToName[s.from_member] || 'Unknown',
            _settleTo:   memberIdToName[s.to_member] || 'Unknown',
          }));

        // Build a map from display-name → { isGhost, memberId, userId } so the
        // UI can tell apart real connected members from ghost members without
        // knowing about UUIDs.
        //
        // `userId` is the member's ACCOUNT id (profiles.id / auth.uid()), and it
        // is here for one reason: so the UI can work out, without asking the
        // server, whether the signed-in person would be allowed to delete a row
        // (db/23 — the payer of an expense, either party to a settlement, or the
        // group owner). A ghost has no account, so it is null — and because null
        // can never equal a signed-in user's id, nobody matches a ghost and the
        // owner is the only route to deleting a ghost-paid expense. That is
        // exactly what db/23's policy says.
        //
        // This is NOT a security boundary. See the long note next to
        // `deleteDenyReason` in App.jsx.
        const memberMeta = {};
        // Per-member avatar map: display name → avatar_url (or null).
        // Real members look up their photo by user_id; ghosts have no account
        // so they get null and the UI falls back to initials.
        const memberAvatars = {};
        // Per-member payment note: display name → free-text "how to pay me"
        // string (or null). Keyed by display NAME exactly like memberAvatars,
        // because the settle-up UI works in names, not user ids. Ghosts have no
        // account and therefore no note.
        const memberPaymentNotes = {};
        const memberUpiIds = {};
        members.forEach(m => {
          const displayName = memberDisplayName(m, profilesMap);
          memberMeta[displayName] = {
            isGhost:  m.ghost_name !== null && m.ghost_name !== undefined,
            memberId: m.id,
            // The account behind this member, or null for a ghost. `|| null`
            // rather than leaving it undefined so a missing value is always the
            // same value — `undefined === undefined` is true, and an accidental
            // comparison of two unknowns must never read as a match.
            userId:   m.user_id || null,
          };
          memberAvatars[displayName] = m.user_id ? (avatarMap[m.user_id] || null) : null;
          memberPaymentNotes[displayName] = m.user_id ? (paymentNoteMap[m.user_id] || null) : null;
          memberUpiIds[displayName]       = m.user_id ? (paymentUpiMap[m.user_id]  || null) : null;
        });

        // Deleted expenses/settlements for the Activity timeline (db/23).
        // Already newest-first from the query's `deleted_at desc`, and .filter
        // preserves that order. Every field is a SNAPSHOT taken when the row
        // was deleted, so nothing here needs the (now absent) original row.
        //   deletedByName : the name captured at deletion time. Falls back to a
        //                   profiles lookup for rows written before that column
        //                   existed, then to 'Someone' — never blank, never
        //                   "undefined".
        const deletions = rawDeletions
          .filter(d => d.group_id === g.id)
          .map(d => ({
            id:            d.id,
            kind:          d.kind === 'settlement' ? 'settlement' : 'expense',
            itemId:        d.item_id,
            description:   d.description || '',
            amount:        d.amount == null ? null : Number(d.amount),
            payerName:     d.payer_name || '',
            deletedByName: d.deleted_by_name || profilesMap[d.deleted_by] || 'Someone',
            deletedAt:     d.deleted_at,
          }));

        // One "joined" event per member for the Activity timeline.
        //   name      : display name (real member's profile name, or ghost name)
        //   isGhost   : true when there's no linked account (no user_id)
        //   createdAt : when the member row was created (existing column)
        const memberJoins = members.map(m => ({
          name:      memberDisplayName(m, profilesMap),
          isGhost:   !m.user_id,
          createdAt: m.created_at,
        }));

        return {
          id:             g.id,
          name:           g.name,
          type:           g.type,
          owner_id:       g.owner_id,
          // Per-group currency code (e.g. 'USD', 'EUR'). Falls back to 'USD'
          // when the db/06 column hasn't been added yet (row.currency is then
          // undefined). Display-only — no money is ever converted.
          currency:       g.currency || 'USD',
          people,
          expenses:       [...expenses, ...settlements],
          // Internal maps — not used by UI rendering but needed by write helpers.
          _nameToMemberId: nameToMemberId,
          _memberIdToName: memberIdToName,
          // Per-member metadata for the UI (ghost badge, delete-permission
          // preview, etc.).
          // Shape: { [displayName]: { isGhost: bool, memberId: uuid,
          //                           userId: uuid|null } }
          _memberMeta: memberMeta,
          // Per-member avatar URLs for the UI. Shape: { [displayName]: url|null }.
          // Ghosts and members without a photo are null → Avatar shows initials.
          _memberAvatars: memberAvatars,
          // Per-member "how to pay me" notes for the settle-up UI.
          // Shape: { [displayName]: string|null }. Null for ghosts, for anyone
          // who hasn't written one, and for everyone when neither db/20 nor
          // db/21 has been run (nothing to read from in that case).
          // Display only — the app never touches money (see CLAUDE.md §8).
          _memberPaymentNotes: memberPaymentNotes,
          // Structured UPI ids (db/29). Shape: { [displayName]: string|null }.
          // The UPI button prefers this over parsing the free-text note above,
          // which cannot tell which handle was meant when someone writes two.
          _memberUpiIds: memberUpiIds,
          // "X joined" events for the Activity timeline. Shape:
          // [{ name, isGhost, createdAt }]. One entry per member.
          _memberJoins: memberJoins,
          // "X deleted Y" events for the Activity timeline (db/23), newest
          // first. Shape: [{ id, kind, itemId, description, amount, payerName,
          // deletedByName, deletedAt }]. ALWAYS an array: an empty one when the
          // group has no deletions, and also when db/23 hasn't been run, so
          // every consumer can treat "no audit table" and "nothing deleted"
          // identically and neither renders anything.
          _deletions: deletions,
        };
      });

      setGroups(assembled);
      // A completed fetch means what's on screen is current again.
      setStale(false);
      retryAttemptRef.current = 0;

      // Keep active group stable across refetches; fall back to first group.
      setActiveGroupId(prev => {
        const next = (prev && assembled.some(g => g.id === prev))
          ? prev
          : assembled[0]?.id ?? null;

        // Persist the fresh snapshot so offline opens show current data.
        // We compute `next` here since setActiveGroupId is not yet committed.
        saveSnapshot(userId, assembled, next);
        return next;
      });

    } catch (err) {
      console.error('[store] fetchAll error:', err);

      // If this is a network failure AND we already have snapshot data, keep
      // the snapshot silently (the offline banner in App.jsx tells the user).
      // Only show an error when we have NO data at all.
      if (isNetworkError(err) || isTransientTokenError(err)) {
        // Stay on snapshot (or empty) — do not wipe what the user can see.
        // No `error` here; the offline banner covers connectivity. But mark it
        // stale so the UI says the figures may be out of date — the offline
        // banner alone doesn't, and a wrong balance read as current is exactly
        // the failure this guards against.
        setStale(true);
        // Nothing else ever clears `stale`, so without a retry a failed first
        // load is terminal until the user manually taps Refresh.
        scheduleRetry();
      } else {
        setError(err.message || 'Failed to load data. Please try again.');
      }
    } finally {
      if (watchdogRef.current) { clearTimeout(watchdogRef.current); watchdogRef.current = null; }
      setLoading(false);
    }
    // Depend on the two FIELDS actually used above (display_name, to seed the
    // profiles map, and avatar_url, to seed the avatar map) — NOT on the
    // `profile` OBJECT. AuthProvider hands us a
    // fresh object identity on every profile load, which recreated fetchAll,
    // which re-fired the mount effect that calls it. That churn was invisible
    // before because a failed fetch simply gave up; now that failures schedule
    // a retry, each re-fire started ANOTHER retry chain and they stacked —
    // measured as ~11 requests where 5 were intended. Primitives compare by
    // value, so an identical profile re-fetch is now a no-op.
  }, [userId, profile?.display_name, profile?.avatar_url, scheduleRetry]);

  // Keep the ref current so realtime callbacks always call the latest version.
  fetchRef.current = fetchAll;

  // ── Flush outbox ────────────────────────────────────────────────────────────
  // Replay queued writes in FIFO order against Supabase.
  // - On success or 23505 (already there): drop the item and continue.
  // - On network error: stop — the rest stays queued.
  // - On real server error: drop the item (can't retry a bad write) and log it.
  // After a clean flush, trigger a fetchAll to reconcile with server truth.
  const flushOutbox = useCallback(async () => {
    if (!userId) return;
    if (isFlushingRef.current) return; // re-entrancy guard
    if (outboxRef.current.length === 0) return;

    isFlushingRef.current = true;
    let didFlushAnything = false;

    try {
      // Process items one at a time in order (FIFO).
      // We re-read outboxRef.current each iteration because commitOutbox mutates it.
      while (outboxRef.current.length > 0) {
        // Stop if we've gone offline mid-flush.
        if (!navigator.onLine) break;

        const item = outboxRef.current[0];
        const { opId, kind, payload } = item;

        let dbError = null;

        try {
          if (kind === 'expense.insert') {
            // Supply the client-generated id so the insert is idempotent.
            // insertAttributed, not a bare insert: a write queued offline still
            // carries its `created_by` (db/24), and the column may STILL be
            // missing when the outbox finally flushes. Dropping the op then
            // would lose the expense outright — the one outcome this file has
            // spent a lot of effort avoiding.
            ({ error: dbError } = await insertAttributed('expenses', payload));

          } else if (kind === 'expense.update') {
            // Strip the primary key from the update body — use it only in .eq().
            // eslint-disable-next-line no-unused-vars
            const { id: _updateId, ...updateFields } = payload;
            ({ error: dbError } = await supabase
              .from('expenses')
              .update(updateFields)
              .eq('id', payload.id));

          } else if (kind === 'expense.delete') {
            ({ error: dbError } = await supabase
              .from('expenses')
              .delete()
              .eq('id', payload.id));

          } else if (kind === 'settlement.insert') {
            // Same ladder as expense.insert above, for the same reason.
            ({ error: dbError } = await insertAttributed('settlements', payload));

          } else if (kind === 'settlement.delete') {
            ({ error: dbError } = await supabase
              .from('settlements')
              .delete()
              .eq('id', payload.id));
          }
        } catch (fetchErr) {
          // fetch() itself threw — still offline.
          if (isNetworkError(fetchErr)) break;
          // Unexpected JS error: drop and continue so we don't get stuck.
          console.error('[store] flush unexpected error for op', opId, fetchErr);
          commitOutbox(dequeue(outboxRef.current, opId));
          continue;
        }

        if (!dbError) {
          // Success.
          commitOutbox(dequeue(outboxRef.current, opId));
          didFlushAnything = true;
        } else if (isUniqueViolation(dbError)) {
          // Row already exists (duplicate sync) — treat as success, drop it.
          console.log('[store] flush: 23505 unique violation for op', opId, '— dropping as already synced');
          commitOutbox(dequeue(outboxRef.current, opId));
          didFlushAnything = true;
        } else if (isNetworkError(dbError)) {
          // Still offline — stop and leave the rest queued.
          break;
        } else {
          // Real server error (RLS, constraint, etc.) — drop and log.
          // We cannot retry a semantically bad write.
          console.error('[store] flush: server rejected op', opId, dbError);
          commitOutbox(dequeue(outboxRef.current, opId));
          // Don't surface this to the user as an error — the optimistic change
          // is already shown; a silent server reject is better than an alert
          // for an op the user triggered while offline.
        }
      }
    } finally {
      isFlushingRef.current = false;
    }

    // After a successful flush, refetch to reconcile with server truth.
    // This also replaces any _offline-flagged rows with the authoritative ones.
    if (didFlushAnything) {
      await fetchRef.current();
    }
  }, [userId, commitOutbox]);

  // ── initial load ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!userId) return;
    setLoading(true);
    fetchAll().then(() => {
      // If there were pending ops and we're online, try to flush immediately.
      if (navigator.onLine && outboxRef.current.length > 0) {
        flushOutbox();
      }
    });
  }, [userId, fetchAll, flushOutbox]);

  // ── Learned categories (db/19) ─────────────────────────────────────────────
  // Loaded once per sign-in. Deliberately NOT part of fetchAll: it is small,
  // unrelated to group data, and a failure here must not take the dashboard
  // down. If db/19 hasn't been run the query errors and we simply carry on with
  // an empty map — categorisation falls back to the built-in RULES.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase
          .from('category_overrides')
          .select('merchant, category')
          .eq('user_id', userId);
        if (cancelled || error || !data) return;
        const map = {};
        data.forEach(r => { if (r.merchant) map[r.merchant] = r.category; });
        categoryOverridesRef.current = map;
        setCategoryOverrides(map);
      } catch (e) {
        /* table missing or offline — built-in rules still work */
      }
    })();
    return () => { cancelled = true; };
  }, [userId]);

  // ── online / offline tracking ──────────────────────────────────────────────
  useEffect(() => {
    const handleOnline = () => {
      setOnline(true);
      // Flush any queued ops now that we have connectivity.
      flushOutbox();
    };
    const handleOffline = () => {
      setOnline(false);
    };

    window.addEventListener('online',  handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online',  handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [flushOutbox]);

  // ── realtime ───────────────────────────────────────────────────────────────
  // Subscribe to all relevant tables. On any change (insert/update/delete)
  // we do a simple full refetch — straightforward and correct.
  // We skip the refetch while we have unsynced ops in the outbox: a refetch
  // at that point would wipe the optimistic state. The reconciliation happens
  // after flushOutbox() succeeds instead.
  // (Re)open the realtime channel. Kept as a callable so the resume handler can
  // rebuild it after the socket dies during background suspension.
  const subscribeRealtime = useCallback(() => {
    if (!userId) return;
    if (channelRef.current) { supabase.removeChannel(channelRef.current); channelRef.current = null; }

    const onChange = () => { if (outboxRef.current.length === 0) fetchRef.current?.(); };
    channelRef.current = supabase
      .channel('expense-splitter-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'groups' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'group_members' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'expenses' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'settlements' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'connections' }, onChange)
      .subscribe();
  }, [userId]);

  useEffect(() => {
    subscribeRealtime();
    // Clean up when the user signs out or component unmounts.
    return () => {
      if (channelRef.current) { supabase.removeChannel(channelRef.current); channelRef.current = null; }
    };
  }, [subscribeRealtime]);

  // ── resume from background ───────────────────────────────────────────────────
  // A PWA/tab suspended in the background comes back with a dead realtime socket
  // and possibly a stale auth token — which is what leaves the app "stuck loading"
  // until a manual close/reopen. When we return to the foreground (or regain
  // network), rebuild the socket, nudge the token, and refetch fresh data.
  useEffect(() => {
    if (!userId) return;
    let lastRun = 0;
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastRun < 3000) return;   // one event; visibilitychange + focus can both fire
      lastRun = now;

      // A fresh budget on every return to the app. Without this, someone who
      // opened the app during a bad spell burned the fast retries, and coming
      // back later inherited an exhausted counter — so the one refetch below
      // was their only chance, and a failure dropped them straight onto the
      // slow heartbeat. Reopening the app is the clearest possible signal that
      // a person wants current figures NOW; it should try hard, not shrug.
      retryAttemptRef.current = 0;
      if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null; }

      subscribeRealtime();
      // Nudge the token, but NEVER gate the refetch on it. getSession() awaits a
      // refresh_token POST and @supabase/auth-js ships no fetch timeout, so a
      // socket iOS froze while we were backgrounded can leave it pending
      // forever — and the old `.finally(...)` meant the refetch then never ran.
      // Ordering is unnecessary: PostgREST requests resolve the token
      // themselves via SupabaseClient._getAccessToken.
      Promise.resolve(supabase.auth.getSession()).catch(() => {});
      fetchRef.current?.();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [userId, subscribeRealtime]);

  // ── helper: find group ─────────────────────────────────────────────────────
  const findGroup = (groupId) => groups.find(g => g.id === groupId);

  // ── offline-capable write helper ───────────────────────────────────────────
  // Shared logic for expense/settlement writes:
  //   1. Apply optimistic change to in-memory state immediately.
  //   2. Try Supabase.
  //   3a. On success: refetch (authoritative data replaces optimistic row).
  //   3b. On network error: enqueue to outbox, keep optimistic state.
  //   3c. On real server error: roll back optimistic state, surface error.
  //
  // `optimisticGroups`  : the groups array AFTER the optimistic change.
  // `op`                : the outbox item { opId, kind, payload, groupId }.
  // `supabaseCall`      : async function () => { error } — the actual DB call.
  async function offlineWrite(optimisticGroups, op, supabaseCall) {
    // Step 1: apply optimistically.
    setGroups(optimisticGroups);

    let dbError = null;
    let caughtNetworkError = false;

    try {
      ({ error: dbError } = await supabaseCall());
    } catch (fetchErr) {
      if (isNetworkError(fetchErr)) {
        caughtNetworkError = true;
      } else {
        // Unexpected JS error — treat as network failure to be safe.
        caughtNetworkError = true;
        console.error('[store] offlineWrite unexpected error:', fetchErr);
      }
    }

    if (!dbError && !caughtNetworkError) {
      // Success: refetch to get the authoritative server data.
      await fetchRef.current();
      return;
    }

    if (caughtNetworkError || isNetworkError(dbError)) {
      // Network failure — queue the op and persist both outbox and snapshot.
      const newOutbox = enqueue(outboxRef.current, op);
      commitOutbox(newOutbox);
      // Persist snapshot with optimistic state so offline → close → reopen works.
      setActiveGroupId(prev => {
        saveSnapshot(userId, optimisticGroups, prev);
        return prev;
      });
      return;
    }

    // Real server error — roll back optimistic change and tell the user.
    // We roll back by re-setting groups to the pre-optimistic state (before our
    // setGroups call above). Since we haven't called fetchRef yet, the previous
    // React state (before this function was called) is still in `groups`.
    // We trigger a refetch to restore authoritative state cleanly.
    //
    // Special case: if this is a custom-split expense and db/07 hasn't been run
    // yet, the DB rejects 'custom' / the missing split_detail column. Show the
    // plain "run the migration" instruction instead of a raw Postgres message.
    // ORDER MATTERS, and getting it wrong made every write failure silent.
    //
    // This used to setError(...) and THEN refetch. But fetchAll's first act is
    // setError(null) — reasonably, since a successful load means whatever went
    // wrong before is no longer worth showing. So the message was set and then
    // wiped microseconds later by the very refetch that follows it. The user saw
    // the row vanish optimistically, reappear when the fetch landed, and no
    // explanation at any point.
    //
    // That is why a refused delete looked like nothing happening. It cost five
    // rounds of diagnosis: the rule was right, the message was right, the banner
    // was right — and none of it could ever be seen, because the error was being
    // erased by the line directly beneath it. Moving the banner to the top of
    // the viewport (a real improvement in its own right) could not have helped;
    // there was nothing left to display.
    //
    // So: restore authoritative state FIRST, and report only once the refetch
    // has finished clearing errors. Anything set after this point survives.
    await fetchRef.current();

    setError(
      // A refused delete already carries a sentence meant for the user
      // ("Only the person who paid... can delete this"). Prefixing it with
      // "Could not save:" would turn a clear explanation into noise.
      dbError.code === DELETE_REFUSED_CODE
        ? dbError.message
        : (customSplitSetupMessage(dbError) ||
           ('Could not save: ' + (dbError.message || 'Server error')))
    );
  }

  // ── actions ────────────────────────────────────────────────────────────────

  const actions = {

    // ── Switch active group (local only, no DB call needed) ──────────────────
    switchGroup(groupId) {
      setActiveGroupId(groupId);
    },

    // ── Remember a category the user chose for a merchant (db/19) ───────────
    //
    // Called when someone corrects an expense's category. `merchant` is the
    // normalised token from merchantKey() in App.jsx, not the raw name — two
    // Uber trips have different digits but must share one learned category.
    //
    // Upsert, so correcting the same merchant twice keeps the LATEST choice
    // rather than erroring on the primary key.
    //
    // Returns { error } instead of throwing: failing to learn a preference must
    // never block saving the expense itself, which is what the user actually
    // asked for.
    async rememberCategory(merchant, category) {
      if (!userId || !merchant || !category) return {};
      try {
        const { error } = await supabase
          .from('category_overrides')
          .upsert({
            user_id:    userId,
            merchant,
            category,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'user_id,merchant' });
        if (error) return { error: error.message };
        // Update BOTH the ref and the state. The ref alone was not enough: the
        // UI consumes the state value, so writing only the ref meant a freshly
        // learned category didn't reach the expense form until a reload —
        // exactly the opposite of the "learns as you go" behaviour intended.
        const next = { ...categoryOverridesRef.current, [merchant]: category };
        categoryOverridesRef.current = next;
        setCategoryOverrides(next);
        return {};
      } catch (e) {
        return { error: String(e?.message ?? e) };
      }
    },

    // ── Save the user's pinned groups (dashboard ordering) ───────────────────
    // Writes a jsonb array of group ids to profiles.pinned_groups (db/13).
    //
    // Lives on `profiles` because that table already has a policy letting a user
    // update their own row, so no new RLS policy was needed.
    //
    // Returns { error } rather than throwing. The caller treats a failure as
    // "persist locally instead", so pinning still works before db/13 is run —
    // the same graceful-degradation pattern used for preferred_currency. A
    // missing column surfaces as PostgREST error 42703.
    async savePinnedGroups(ids) {
      if (!userId) return { error: 'Not signed in.' };
      // try/catch as well as the { error } check: a missing column comes back
      // as a normal PostgREST error object, but a dropped connection THROWS.
      // Both must surface the same way or the caller's local fallback is
      // skipped and the user silently loses their pin.
      try {
        const { error } = await supabase
          .from('profiles')
          .update({ pinned_groups: ids })
          .eq('id', userId);
        if (error) return { error: error.message, code: error.code };
        return {};
      } catch (e) {
        return { error: String(e?.message ?? e) };
      }
    },

    // ── Add or edit an expense ───────────────────────────────────────────────
    // OFFLINE-CAPABLE. Generates a client-side UUID for new expenses so the id
    // is stable whether it syncs now or later.
    async upsertExpense(groupId, uiExpense) {
      const group = findGroup(groupId);
      if (!group) return;

      const paidByMemberId = group._nameToMemberId[uiExpense.paidBy];
      if (!paidByMemberId) {
        setError(`Member "${uiExpense.paidBy}" not found in this group.`);
        return;
      }

      const isUpdate = !!(uiExpense._isExistingDbRow && uiExpense.id);

      // Build the DB row with exact schema column names.
      // For inserts we supply a client-generated id so the row has a stable
      // identity before (and after) it reaches the server.
      // Custom split: the UI hands us splitDetail keyed by display NAME
      // ({ "Shailja": 70, "Ravi": 30 }). The DB wants it keyed by the member's
      // group_members.id ({ "<uuid>": 70, ... }), so translate names→ids here
      // with this group's name→id map. For every OTHER split mode we store null
      // (those modes compute each person's share from the rules, so there's
      // nothing per-person to remember).
      let splitDetailForDb = null;
      if (uiExpense.splitMode === 'custom' && uiExpense.splitDetail) {
        splitDetailForDb = {};
        Object.entries(uiExpense.splitDetail).forEach(([name, amt]) => {
          const memberId = group._nameToMemberId[name];
          if (memberId) splitDetailForDb[memberId] = Number(amt);
        });
      }

      const row = {
        id:           isUpdate ? uiExpense.id : crypto.randomUUID(),
        group_id:     groupId,
        name:         uiExpense.name,
        amount:       Number(uiExpense.amount),
        date:         uiExpense.date,
        category:     uiExpense.category,
        paid_by:      paidByMemberId,
        split_mode:   uiExpense.splitMode,
        note:         uiExpense.note || null,
        // Per-person amounts for a custom split (or null for the other modes).
        split_detail: splitDetailForDb,
      };

      // Foreign-currency columns (db/28) are attached ONLY when the expense was
      // actually entered in another currency.
      //
      // Two reasons for the condition rather than always sending nulls. It
      // keeps an ordinary same-currency expense working on a project where
      // db/28 has not been run — PostgREST rejects the whole insert for an
      // unknown column, so sending them unconditionally would break every
      // expense to support a feature most groups never touch. And the db/28
      // constraint requires all three or none, so they must travel together.
      //
      // `amount` is already the converted, group-currency value; the UI does
      // the arithmetic so the number saved is the number the user was shown
      // before saving.
      if (uiExpense.originalCurrency && uiExpense.fxRate) {
        row.original_amount   = Number(uiExpense.originalAmount);
        row.original_currency = uiExpense.originalCurrency;
        row.fx_rate           = Number(uiExpense.fxRate);
      }

      // Who recorded this (db/24). INSERT ONLY, deliberately: on an edit the
      // original author has to stand. Re-stamping it would let whoever last
      // fixed a typo become the person the record names — an attribution that
      // quietly rewrites itself is worse than none, which is the whole point of
      // db/24's `created_by = auth.uid()` guard. The update branch below strips
      // the id anyway, and the column is simply absent from `row` on an edit.
      if (!isUpdate) row.created_by = userId;

      // Participants: WHO this expense is split among (a list of group_members
      // ids). We decide them in priority order:
      //
      //  1. The user picked explicitly in the "Split among" selector
      //     (equal/full): uiExpense.participants is an array of display NAMES.
      //     Translate names→ids and store exactly those — on INSERT AND UPDATE
      //     alike, so editing an expense to fix its participants actually saves.
      //
      //  2. Custom split: nobody used the picker, but the per-person split_detail
      //     already says who's involved (the people with amounts). Record those
      //     same member ids as the participants.
      //
      //  3. Fallback (personal, or no selection at all):
      //       • INSERT → snapshot the group's CURRENT member ids (every real +
      //         ghost member present right now). Adding a member later will NOT
      //         pull them into this old expense.
      //       • UPDATE → leave participants untouched: we omit the column from
      //         the update below so the original snapshot is preserved.
      let participantIds = null; // null = "don't set it" (handled per-branch)
      if (Array.isArray(uiExpense.participants) && uiExpense.participants.length) {
        // 1. Explicit selection (names → ids). Drop any name we can't resolve.
        participantIds = uiExpense.participants
          .map(name => group._nameToMemberId[name])
          .filter(Boolean);
      } else if (uiExpense.splitMode === 'custom' && splitDetailForDb) {
        // 2. Custom: the ids that have an amount in split_detail.
        participantIds = Object.keys(splitDetailForDb);
      }

      if (participantIds && participantIds.length) {
        // Cases 1 & 2: set on both insert and update.
        row.participants = participantIds;
      } else if (!isUpdate) {
        // 3a. Fallback on insert: snapshot all current members.
        row.participants = Object.values(group._nameToMemberId);
      }
      // 3b. Fallback on update: do nothing here; the update branch below strips
      //     the column when it's absent, preserving the original snapshot.

      const kind = isUpdate ? 'expense.update' : 'expense.insert';
      const op   = { opId: crypto.randomUUID(), kind, payload: row, groupId };

      // Build the optimistic groups state.
      const optimisticGroups = applyOpToGroups(groups, op);

      await offlineWrite(optimisticGroups, op, () => {
        if (isUpdate) {
          // eslint-disable-next-line no-unused-vars
          const { id, ...updateFields } = row;
          return supabase.from('expenses').update(updateFields).eq('id', row.id);
        } else {
          return insertAttributed('expenses', row);
        }
      });
    },

    // ── Bulk import expenses (from CSV) ──────────────────────────────────────
    // Batch insert — online only (no offline fallback for bulk ops).
    async importExpenses(groupId, rows, { paidByName, splitMode }) {
      const group = findGroup(groupId);
      if (!group) return { error: 'Group not found.' };

      const paidByMemberId = group._nameToMemberId[paidByName];
      if (!paidByMemberId) {
        const msg = `Member "${paidByName}" not found in this group.`;
        setError(msg);
        return { error: msg };
      }

      if (!rows || rows.length === 0) {
        return { inserted: 0 };
      }

      // ⚠️ THE ROW ID COMES FROM THE CALLER WHEN IT CAN. This looks like a
      // detail and is actually the whole duplicate-import fix.
      //
      // This used to be an unconditional `crypto.randomUUID()`, which meant
      // every call minted brand-new ids. Consider a 40-row import that COMMITS
      // on the server but whose response is lost — the client aborts at 30s
      // (supabaseClient.js) and shows "Could not import expenses: …". The only
      // sensible thing to do next is press Import again, and with fresh ids
      // that produced 80 rows. Our own error message walked the user into it.
      //
      // The manual add path never had this problem because it generates the id
      // ONCE and replays the same one (store.js ~1330), so a retry collides
      // with the primary key and is swallowed as already-done. Import now
      // borrows that: ImportModal holds an id per preview row and sends it back
      // unchanged on a retry, so attempt two is a no-op instead of a duplicate.
      //
      // The fallback stays for any caller that does not supply ids — losing the
      // protection is better than throwing.
      const dbRows = rows.map(r => ({
        id:         r._id || crypto.randomUUID(),
        group_id:   groupId,
        name:       r.name,
        amount:     Number(r.amount),
        date:       r.date,
        category:   r.category || 'Other',
        paid_by:    paidByMemberId,
        split_mode: splitMode,
        note:       r.note || null,
        // Who ran the import (db/24). The rows may all be attributed to someone
        // ELSE as the payer, which is exactly when "recorded by …" earns its
        // keep — twenty rows nobody remembers adding.
        created_by: userId,
      }));

      const { error: dbError } = await insertAttributed('expenses', dbRows);

      if (dbError) {
        // 23505 = these ids are already in the table, i.e. the previous attempt
        // DID commit and only its response went missing. That is success that
        // looked like failure, so report it as success.
        //
        // PostgREST sends the whole batch as ONE atomic INSERT, so it is all or
        // nothing: a 23505 here means every row landed, never a partial set.
        // (Rows carry ids minted once per preview, so a retry replays exactly
        // the same batch.)
        if (isUniqueViolation(dbError)) {
          await fetchRef.current();
          return { inserted: dbRows.length, alreadyPresent: true };
        }
        setError('Could not import expenses: ' + dbError.message);
        return { error: dbError.message };
      }

      await fetchRef.current();
      return { inserted: dbRows.length };
    },

    // ── Scan a receipt or statement (AI vision) ──────────────────────────────
    // The browser sends the picked file (already turned into base64 + its
    // mime type) up to the `scan-receipt` Supabase Edge Function. That function
    // does the AI reading and hands back a list of expenses.
    //
    // We return a plain result object so the calling UI can show the message
    // inline (next to the file picker), rather than as a global red banner:
    //   • success → { ok: true, expenses: [{ date, description, amount, category }] }
    //   • failure → { ok: false, message: '…friendly text…' }
    async scanReceipt(fileBase64, mimeType) {
      try {
        const { data, error } = await supabase.functions.invoke('scan-receipt', {
          body: { fileBase64, mimeType },
        });

        // `error` is set when the request itself failed (network, 404, the
        // function threw, etc.). We translate the common "it isn't deployed
        // yet" cases into one friendly sentence; everything else we pass
        // through so the owner can see the real detail.
        if (error) {
          let raw = error.message || String(error);
          // supabase-js reports a generic "non-2xx status code" here; the REAL
          // reason is in the function's JSON error body on error.context (a
          // Response). Read it so the owner sees e.g. a missing GEMINI_API_KEY or
          // a Gemini error, instead of the unhelpful generic message.
          let quotaHit = null;
          let rateLimited = null;
          try {
            if (error.context && typeof error.context.json === 'function') {
              const body = await error.context.json();
              if (body?.error) {
                raw = body.error + (body.detail ? ` — ${String(body.detail).slice(0, 300)}` : '');
              }
              // Running out of free scans is NOT a failure — it's an expected
              // state with a different remedy. Flagged so the UI can offer an
              // upgrade instead of "something went wrong, try again", which
              // would invite the user to retry something that cannot succeed.
              if (body?.code === 'scan_quota_exceeded') {
                quotaHit = { used: body.used, limit: body.limit, isPremium: body.isPremium };
              }
              // Rate limited is a DIFFERENT remedy from out-of-quota: waiting
              // fixes it, upgrading does not. Telling someone to buy more when
              // they just need to pause would be both wrong and annoying.
              if (body?.code === 'scan_rate_limited') {
                rateLimited = { retryAfterSeconds: body.retryAfterSeconds, message: body.error };
              }
            }
          } catch (_) { /* body wasn't JSON — keep the original message */ }
          if (rateLimited) {
            return { ok: false, rateLimited: true, ...rateLimited, message: rateLimited.message || raw };
          }
          if (quotaHit) {
            return { ok: false, quotaExceeded: true, ...quotaHit, message: raw };
          }
          if (looksUndeployed(raw)) {
            return { ok: false, message: NOT_DEPLOYED_MSG };
          }
          return { ok: false, message: raw };
        }

        // The function can also report a problem in its JSON body
        // (e.g. { ok: false, error: 'No image' }) even with a 200 status.
        if (!data || data.ok !== true) {
          const detail = data?.error || data?.detail || data?.message;
          return { ok: false, message: detail || 'Scanning failed — please try again.' };
        }

        // `quota` is absent until db/16 is run and the function redeployed, so
        // every consumer must treat it as optional.
        return {
          ok: true,
          expenses: Array.isArray(data.expenses) ? data.expenses : [],
          quota: data.quota,
        };
      } catch (err) {
        // A thrown error usually means the request never reached a deployed
        // function (offline, blocked, or the function does not exist).
        const raw = err?.message || String(err);
        if (looksUndeployed(raw)) {
          return { ok: false, message: NOT_DEPLOYED_MSG };
        }
        return { ok: false, message: raw };
      }
    },

    // ── Delete an expense or settlement ──────────────────────────────────────
    // OFFLINE-CAPABLE.
    //
    // Also writes an append-only audit row (db/23) so a deletion stops being
    // invisible: everyone's balances move, and the Activity tab can now say who
    // removed what. See the placement note next to the insert below.
    async deleteExpense(groupId, expenseId, isSettlement) {
      const kind    = isSettlement ? 'settlement.delete' : 'expense.delete';
      const payload = { id: expenseId };
      const op      = { opId: crypto.randomUUID(), kind, payload, groupId };

      // SNAPSHOT FIRST. Once the row is gone there is nothing left to read, and
      // the audit row has to stand on its own: "Ravi deleted 'Hotel', $100.00,
      // paid by Alex". We take it from the in-memory group, which still holds
      // the pre-delete state here — applyOpToGroups below returns a NEW array
      // rather than mutating this one.
      const group  = findGroup(groupId);
      const target = (group?.expenses || []).find(e => e.id === expenseId);

      const auditRow = {
        group_id:    groupId,
        kind:        isSettlement ? 'settlement' : 'expense',
        item_id:     expenseId,
        description: target?.name ?? null,
        amount:      target?.amount == null ? null : Number(target.amount),
        // A NAME, not an id — the member row may itself be gone later. For a
        // settlement the "payer" is the person who sent the money (_settleFrom);
        // `paidBy` already holds that name too, so it is the fallback.
        payer_name:  (isSettlement ? (target?._settleFrom ?? target?.paidBy) : target?.paidBy) ?? null,
        // Must always be the signed-in user: the RLS insert policy checks
        // `deleted_by = auth.uid()`, and a null there evaluates to NULL and is
        // refused. The column is nullable only so deleting a profile later can
        // null it out instead of blocking the account deletion.
        deleted_by:  userId,
        // Snapshot of the deleter's name for the same reason as payer_name —
        // after the profile is removed the id says nothing. This is what the
        // Activity row displays.
        deleted_by_name: profile?.display_name || 'Me',
      };

      const optimisticGroups = applyOpToGroups(groups, op);

      await offlineWrite(optimisticGroups, op, async () => {
        const table = isSettlement ? 'settlements' : 'expenses';
        // `.select('id')` is LOAD-BEARING, not decoration. RLS does not report a
        // refusal as an error: db/23 narrowed deletes to the payer or the group
        // owner, and when the policy excludes a row PostgREST simply deletes
        // NOTHING and returns success. Without asking for the deleted rows back
        // there is no way to tell "removed" from "silently refused".
        //
        // That exact gap shipped and was caught in production: a member deleted
        // an expense someone else had paid for, the app reported success, wrote
        // an audit row saying they had deleted it, removed it from the screen —
        // and the next refetch brought it straight back, because it had never
        // been deleted at all. The user retried, so it logged four times. The
        // app was lying in both directions at once.
        const res = await supabase.from(table).delete().eq('id', expenseId).select('id');

        if (!res.error && (!res.data || res.data.length === 0)) {
          // Zero rows and no error. Two different causes, and telling someone
          // the wrong one is its own small betrayal — so find out which. This
          // costs one extra query, and only ever on the failure path.
          let stillThere = false;
          try {
            const check = await supabase.from(table).select('id').eq('id', expenseId).maybeSingle();
            stillThere = !!check.data;
          } catch (e) { /* can't tell — fall through to the permission wording */ }

          return {
            error: {
              code: DELETE_REFUSED_CODE,
              message: stillThere
                ? 'Only the person who paid, or the group owner, can delete this.'
                : 'That entry has already been removed.',
            },
          };
        }

        // WHY THE AUDIT INSERT LIVES HERE, inside the supabaseCall, after the
        // delete has come back clean:
        //   - Outside/above it, the row would be logged even when the delete
        //     never reached the server — an optimistic offline delete gets
        //     queued in the outbox, and logging it would claim something
        //     happened that has not happened yet (and might still be rejected
        //     by RLS when the outbox flushes).
        //   - After offlineWrite returns, we can no longer tell the three
        //     outcomes apart: it reports success, "queued offline" and "rolled
        //     back" all the same way, by returning undefined.
        // Here we know the server accepted the delete, and only here.
        // logDeletion never throws, so `res` is always returned unchanged and
        // the delete's own behaviour — online or offline — is untouched.
        if (!res.error) await logDeletion(auditRow);
        return res;
      });
    },

    // ── Create a new group ───────────────────────────────────────────────────
    // ONLINE-ONLY: creating a group requires a server round-trip to get the
    // group_members UUID needed for every subsequent expense write.
    async createGroup(name, type, extraPeopleNames, currency) {
      if (!navigator.onLine) {
        setError("You're offline — creating or changing groups and people needs a connection. Expenses and settlements you add will sync automatically when you're back online.");
        return null;
      }

      const { data: newGroup, error: gErr } = await supabase
        .from('groups')
        // currency is the per-group code (e.g. 'USD', 'EUR'); default to 'USD'.
        .insert({ name, owner_id: userId, type, currency: currency || 'USD' })
        .select('id')
        .single();

      if (gErr) {
        // If the db/06 currency column hasn't been added yet, the insert fails
        // with a "column ... does not exist" schema error. Give a clear, plain
        // instruction instead of a raw Postgres message.
        setError(currencySetupMessage(gErr) || ('Could not create group: ' + gErr.message));
        return null;
      }

      const newGroupId = newGroup.id;

      const memberRows = [{ group_id: newGroupId, user_id: userId }];
      extraPeopleNames.forEach(n => {
        if (n.trim()) {
          memberRows.push({ group_id: newGroupId, ghost_name: n.trim() });
        }
      });

      const { error: mErr } = await supabase
        .from('group_members')
        .insert(memberRows);

      if (mErr) {
        setError('Could not add members: ' + mErr.message);
      }

      await fetchRef.current();
      setActiveGroupId(newGroupId);
      return newGroupId;
    },

    // ── Edit an existing group's name/type ───────────────────────────────────
    // ONLINE-ONLY.
    async updateGroup(groupId, name, type, currency) {
      if (!navigator.onLine) {
        setError("You're offline — creating or changing groups and people needs a connection. Expenses and settlements you add will sync automatically when you're back online.");
        return;
      }

      const { error: gErr } = await supabase
        .from('groups')
        // currency is the per-group code (e.g. 'USD', 'EUR'); default to 'USD'.
        .update({ name, type, currency: currency || 'USD' })
        .eq('id', groupId);

      if (gErr) {
        // Same db/06 schema-error guard as createGroup.
        setError(currencySetupMessage(gErr) || ('Could not update group: ' + gErr.message));
        return;
      }

      await fetchRef.current();
    },

    // ── Delete a group ───────────────────────────────────────────────────────
    // ONLINE-ONLY. ON DELETE CASCADE handles members/expenses/settlements.
    async deleteGroup(groupId) {
      if (!navigator.onLine) {
        setError("You're offline — creating or changing groups and people needs a connection. Expenses and settlements you add will sync automatically when you're back online.");
        return;
      }

      const { error: gErr } = await supabase
        .from('groups')
        .delete()
        .eq('id', groupId);

      if (gErr) {
        setError('Could not delete group: ' + gErr.message);
        return;
      }

      await fetchRef.current();
    },

    // ── Record a settlement ──────────────────────────────────────────────────
    // OFFLINE-CAPABLE. Client generates the UUID so the row id is stable.
    async recordSettlement(groupId, { from, to, amount, note }) {
      const group = findGroup(groupId);
      if (!group) return;

      const fromMemberId = group._nameToMemberId[from];
      const toMemberId   = group._nameToMemberId[to];

      if (!fromMemberId || !toMemberId) {
        setError('Could not find member for settlement.');
        return;
      }

      const row = {
        id:          crypto.randomUUID(),
        group_id:    groupId,
        from_member: fromMemberId,
        to_member:   toMemberId,
        amount:      Number(amount),
        date:        new Date().toISOString().slice(0, 10),
        note:        note || null,
        // Who recorded this payment (db/24). Load-bearing twice over: the app
        // shows "recorded by …", and db/24's insert policy refuses any row whose
        // created_by is set to anyone but the caller, so attribution on a
        // settlement cannot be forged.
        created_by:  userId,
      };

      const op = {
        opId:    crypto.randomUUID(),
        kind:    'settlement.insert',
        payload: row,
        groupId,
      };

      const optimisticGroups = applyOpToGroups(groups, op);

      await offlineWrite(optimisticGroups, op, () =>
        insertAttributed('settlements', row)
      );
    },

    // ── Add a person (ghost member) to an existing group ─────────────────────
    // ONLINE-ONLY: we need the new member's UUID in the _nameToMemberId map
    // before any offline expense can reference them.
    async addPersonToGroup(groupId, personName) {
      if (!navigator.onLine) {
        setError("You're offline — creating or changing groups and people needs a connection. Expenses and settlements you add will sync automatically when you're back online.");
        return;
      }

      const trimmed = personName.trim();
      if (!trimmed) return;

      const { error: mErr } = await supabase
        .from('group_members')
        .insert({ group_id: groupId, ghost_name: trimmed });

      if (mErr) {
        setError('Could not add person: ' + mErr.message);
        return;
      }
      await fetchRef.current();
    },

    // ── Remove a person (ghost or real) from an existing group ───────────────
    // ONLINE-ONLY.
    async removePersonFromGroup(groupId, personName) {
      if (!navigator.onLine) {
        setError("You're offline — creating or changing groups and people needs a connection. Expenses and settlements you add will sync automatically when you're back online.");
        return;
      }

      const group = findGroup(groupId);
      if (!group) return;

      const memberId = group._nameToMemberId[personName];
      if (!memberId) {
        setError(`Could not find member "${personName}" to remove.`);
        return;
      }

      const meta = group._memberMeta?.[personName];
      if (meta && !meta.isGhost) {
        setError('You cannot remove a real connected member this way. Only ghost members can be removed.');
        return;
      }

      const { error: dErr } = await supabase
        .from('group_members')
        .delete()
        .eq('id', memberId);

      if (dErr) {
        setError('Could not remove member: ' + dErr.message);
        return;
      }

      await fetchRef.current();
    },

    // ── Link a ghost member to a real connected user account ────────────────
    // This is the "link-ghost" flow: the owner has an accepted connection with
    // a real user, and wants to attach that user to a ghost row that already
    // exists in this group.
    //
    // How it works:
    //   1. Look up the ghost's group_members.id using the group's name→id map.
    //   2. UPDATE that row in place: set user_id = the real user's id,
    //      clear ghost_name = null.
    //   THE ROW ID DOES NOT CHANGE — so every expense whose paid_by points at
    //   this row stays perfectly attached. We never delete + reinsert.
    //   3. Refetch so the UI shows the real user's display name instead of the
    //      ghost name.
    //
    // Errors:
    //   - If the RLS policy from db/05_link_ghost_policy.sql has not been run
    //     yet (error code 42501, or message mentions policy/permission/row-level),
    //     we show a friendly setup instruction instead of a raw Postgres error.
    //   - All other errors are shown as-is.
    //
    // ONLINE-ONLY: this is a structural change (like adding/removing a person).
    async linkGhostToUser(groupId, ghostName, userId) {
      if (!navigator.onLine) {
        setError("You're offline — linking a ghost needs a connection. Try again when you're back online.");
        return;
      }

      const group = findGroup(groupId);
      if (!group) {
        setError('Group not found.');
        return;
      }

      // Find the ghost's group_members row id via the display-name map.
      const memberId = group._nameToMemberId[ghostName];
      if (!memberId) {
        setError(`Could not find ghost member "${ghostName}" in this group.`);
        return;
      }

      // Verify this is actually a ghost (belt-and-suspenders check — the RLS
      // policy also enforces it, but a clear message here is friendlier).
      const meta = group._memberMeta?.[ghostName];
      if (meta && !meta.isGhost) {
        setError(`"${ghostName}" is already a real member — only ghost members can be linked.`);
        return;
      }

      // UPDATE in place: set user_id, clear ghost_name.
      // Column names must match db/01_schema.sql exactly.
      const { error: dbError } = await supabase
        .from('group_members')           // table: group_members
        .update({
          user_id:    userId,            // column: user_id (uuid, fk → auth.users)
          ghost_name: null,              // column: ghost_name (text, now null)
        })
        .eq('id', memberId);             // column: id (the same row — no delete/reinsert)

      if (dbError) {
        // RLS/permission errors (code 42501 or message text) mean the owner
        // hasn't run db/05_link_ghost_policy.sql yet. The user gets plain
        // language; the migration name goes to the console (data/errors.js).
        const isRlsError =
          dbError.code === '42501' ||
          (dbError.message || '').toLowerCase().includes('policy') ||
          (dbError.message || '').toLowerCase().includes('permission') ||
          (dbError.message || '').toLowerCase().includes('row-level') ||
          (dbError.message || '').toLowerCase().includes('violates row');

        if (isRlsError) {
          setError(reportSetupError({
            userMessage: genericSaveFailure('that link'),
            devHint: 'link-ghost refused by RLS — run db/05_link_ghost_policy.sql.',
            error: dbError,
          }));
        } else {
          setError('Could not link member: ' + (dbError.message || 'Server error'));
        }
        return;
      }

      // Success: refetch so the name updates to the real user's display name.
      await fetchRef.current();
    },

    // ── Invite a ghost member by email ──────────────────────────────────────
    // Calls the deployed Edge Function `send-invite` (supabase/functions/send-invite/)
    // which emails the person via Resend from hello@splitab.app.
    //
    // This action does NOT call setError globally — invite failures are shown
    // inline in the MembersPanel, not as an app-level banner. We return a small
    // result object the UI can act on directly.
    //
    // Returns: { ok: true }  on success
    //          { ok: false, message: string }  on failure
    //
    // AUTO-CONNECT: we also pass `groupId` and `ghostMemberId` so the invite
    // row records WHICH ghost in WHICH group this invitation is for. When the
    // invitee later opens their link and accept_invite runs, it can connect the
    // two users AND link that exact ghost row to their new account automatically
    // — no manual "Link to account" step needed.
    async inviteGhostByEmail({ email, groupName, inviterName, groupId, ghostMemberId }) {
      // Call the Edge Function. supabase.functions.invoke handles auth headers.
      // We only need to inspect `error`; the response body (data) is ignored.
      let error;
      try {
        ({ error } = await supabase.functions.invoke('send-invite', {
          body: { email, groupName, inviterName, groupId, ghostMemberId },
        }));
      } catch (fetchErr) {
        // The fetch itself threw — likely the function is not deployed, or a
        // network error reached the functions endpoint.
        return {
          ok: false,
          message: "Invite couldn't be sent — the invite email function may not be set up yet.",
        };
      }

      if (error) {
        // Check for signs that the Edge Function isn't deployed or is unreachable.
        // Supabase surfaces these as messages like "Function not found" or
        // "Failed to send a request to the Edge Function".
        const msg = (error.message || '').toLowerCase();
        const notDeployed =
          msg.includes('function not found') ||
          msg.includes('failed to send a request to the edge function') ||
          msg.includes('404') ||
          error.status === 404;

        if (notDeployed) {
          return {
            ok: false,
            message: "Invite couldn't be sent — the invite email function may not be set up yet.",
          };
        }

        // Any other error: the real reason (e.g. "You've sent 20 invites
        // today") is in the function's JSON body on error.context, not in the
        // generic "non-2xx status code" message supabase-js reports.
        let detail = error.message || 'Could not send the invitation. Please try again.';
        try {
          if (error.context && typeof error.context.json === 'function') {
            const body = await error.context.json();
            if (body?.error) detail = body.error;
          }
        } catch (_) { /* not JSON — keep the original */ }
        return { ok: false, message: detail };
      }

      return { ok: true };
    },

    // ── Accept an invite (auto-connect + auto-link the ghost) ────────────────
    // Called once, automatically, when a signed-in user arrives from an invite
    // link (the token was stashed in localStorage by main.jsx). It runs the
    // db/09 `accept_invite(invite_token)` SQL function, which — as the signed-in
    // invitee — creates the accepted connection between the two users and links
    // the ghost row that the inviter prepared to this user's account.
    //
    // Like inviteGhostByEmail, this does NOT use the global error banner; the
    // App shows a small inline notice from the returned result instead.
    //
    // Returns: { ok: true,  inviter, group }   on success
    //          { ok: false, message: string }  on failure
    async acceptInvite(token) {
      const { data, error } = await supabase.rpc('accept_invite', {
        invite_token: token,
      });

      // The function reports trouble two ways: a transport/SQL `error`, or a
      // 200 response whose JSON body says { ok: false, error: '...' } (e.g. the
      // invite was sent to a different email, or it expired). Handle both.
      if (error || data?.ok === false) {
        return {
          ok: false,
          message: data?.error || error?.message || 'Could not accept the invite.',
        };
      }

      // Success: refetch so the newly-joined group and the new connection show
      // up right away without needing a manual reload.
      await fetchRef.current();
      return { ok: true, inviter: data.inviter, group: data.group };
    },

    // ── Show a message in the app's error banner ─────────────────────────────
    // For a problem the UI can establish on its own, with NO server round trip
    // and therefore no write to roll back. Today that means a delete db/23 is
    // certain to refuse: the caller explains it and never calls deleteExpense,
    // so nothing is optimistically removed and the row never moves. Every other
    // error in this file is set on a failure path; this one exists so a failure
    // path can be avoided entirely.
    showError(message) {
      setError(message);
    },

    // ── Clear any error (used by retry / dismiss buttons) ────────────────────
    clearError() {
      setError(null);
    },

    // ── Retry: re-run fetchAll ───────────────────────────────────────────────
    async retry() {
      setLoading(true);
      setError(null);
      await fetchAll();
    },
  };

  return { groups, activeGroupId, loading, error, online, pendingCount, stale, categoryOverrides, actions };
}
