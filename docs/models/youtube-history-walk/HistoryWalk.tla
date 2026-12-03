---------------------------- MODULE HistoryWalk ----------------------------
(* The YouTube Desktop watch-history walk: connectors/youtube/index.ts,
   readHistoryVideoList and scrollHistoryOnce.

   Promise: the walk reports "complete" (stopReason "source-end") only when
   it has read every row YouTube holds.

   The wait after each scroll is not an action. Page and network steps may
   interleave anywhere between two connector steps, so the model allows a
   wait of any length. A fixed 1 s sleep and a wait that returns when the
   row count changes are both behaviours of this model. If the promise
   holds here, it does not depend on how long the wait lasts. *)
EXTENDS Naturals

CONSTANTS
  N,                \* rows in the source (YouTube's whole history)
  B,                \* rows per continuation response (the first page holds B)
  MaxRounds,        \* HISTORY_MAX_SCROLL_ROUNDS
  CheckSourceCount  \* listEndGap "rows_unread" counts rows the responses
                    \* announced (dataItemCount + continuationItemCount)

VARIABLES
  served,     \* rows the page has received from YouTube
  inFlight,   \* a continuation request is outstanding
  nodeSeen,   \* rows whose response event reached Node (onResponse)
  processed,  \* rows the tracker has inspected (HistoryResponseTracker.inspect)
  rendered,   \* rows in the DOM
  parsed,     \* rows the connector has read (parsedCount)
  afterTotal, \* afterScroll.totalRows
  pc, unchanged, rounds, outcome

vars == <<served, inFlight, nodeSeen, processed, rendered, parsed,
          afterTotal, pc, unchanged, rounds, outcome>>

Min(a, b) == IF a < b THEN a ELSE b

(* listEndGap(...) = null, for the history list. dom is domItemCount. *)
Ended(dom) ==
  /\ ~(processed < N)                  \* "continuation": latest response has more
  /\ ~(dom > parsed)                   \* "rows_unread" from the DOM count
  /\ CheckSourceCount => ~(processed > parsed)  \* "rows_unread" from responses

Init ==
  /\ served = Min(B, N) /\ nodeSeen = Min(B, N) /\ processed = Min(B, N)
  /\ rendered = Min(B, N) /\ inFlight = FALSE
  /\ parsed = 0 /\ afterTotal = 0
  /\ pc = "read" /\ unchanged = 0 /\ rounds = 0 /\ outcome = "running"

---------------------------------------------------------------------------
(* Page and network. *)

Receive ==       \* YouTube answers the continuation request
  /\ inFlight /\ inFlight' = FALSE
  /\ served' = Min(served + B, N)
  /\ UNCHANGED <<nodeSeen, processed, rendered, parsed, afterTotal, pc,
                 unchanged, rounds, outcome>>

SeeInNode ==     \* page.on("response") fires; may lag the page's own render
  /\ nodeSeen < served /\ nodeSeen' = served
  /\ UNCHANGED <<served, inFlight, processed, rendered, parsed, afterTotal,
                 pc, unchanged, rounds, outcome>>

Inspect ==       \* the tracker's pending chain inspects the body
  /\ processed < nodeSeen /\ processed' = nodeSeen
  /\ UNCHANGED <<served, inFlight, nodeSeen, rendered, parsed, afterTotal,
                 pc, unchanged, rounds, outcome>>

Render ==        \* the page appends one row to the DOM
  /\ rendered < served /\ rendered' = rendered + 1
  /\ UNCHANGED <<served, inFlight, nodeSeen, processed, parsed, afterTotal,
                 pc, unchanged, rounds, outcome>>

---------------------------------------------------------------------------
(* Connector. Each action is one awaited call. *)

Stop(o) == outcome' = o /\ pc' = "done"

ReadRows ==      \* readHistoryPageInBrowser batches until offset >= totalRows
  /\ pc = "read" /\ parsed' = rendered /\ pc' = "check"
  /\ UNCHANGED <<served, inFlight, nodeSeen, processed, rendered, afterTotal,
                 unchanged, rounds, outcome>>

FlushBeforeEnd == \* responseTracker.flush()
  /\ pc = "check" /\ processed' = nodeSeen /\ pc' = "checkEnd"
  /\ UNCHANGED <<served, inFlight, nodeSeen, rendered, parsed, afterTotal,
                 unchanged, rounds, outcome>>

CheckEnd ==      \* readListEndInBrowser, then the offset >= totalRows branch
  /\ pc = "checkEnd"
  /\ IF Ended(rendered) THEN Stop("complete") /\ UNCHANGED <<inFlight, rounds>>
     ELSE IF rounds >= MaxRounds THEN Stop("scroll-budget") /\ UNCHANGED <<inFlight, rounds>>
     ELSE /\ pc' = "flushAfter" /\ rounds' = rounds + 1   \* scrollHistoryOnce
          /\ inFlight' = (inFlight \/ served < N)
          /\ UNCHANGED outcome
  /\ UNCHANGED <<served, nodeSeen, processed, rendered, parsed, afterTotal,
                 unchanged>>

FlushAfter ==    \* the wait, then responseTracker.flush()
  /\ pc = "flushAfter" /\ processed' = nodeSeen /\ pc' = "countAfter"
  /\ UNCHANGED <<served, inFlight, nodeSeen, rendered, parsed, afterTotal,
                 unchanged, rounds, outcome>>

CountAfter ==    \* readHistoryPageInBrowser({offset: 0, limit: 1})
  /\ pc = "countAfter" /\ afterTotal' = rendered /\ pc' = "endAfter"
  /\ UNCHANGED <<served, inFlight, nodeSeen, processed, rendered, parsed,
                 unchanged, rounds, outcome>>

EndAfter ==      \* readListEndInBrowser, then the source-end and stall checks
  /\ pc = "endAfter"
  /\ IF parsed = afterTotal /\ Ended(rendered) THEN Stop("complete") /\ UNCHANGED unchanged
     ELSE IF afterTotal <= parsed
          THEN IF unchanged + 1 >= 2 THEN Stop("stalled") /\ unchanged' = unchanged + 1
               ELSE unchanged' = unchanged + 1 /\ pc' = "read" /\ UNCHANGED outcome
          ELSE unchanged' = 0 /\ pc' = "read" /\ UNCHANGED outcome
  /\ UNCHANGED <<served, inFlight, nodeSeen, processed, rendered, parsed,
                 afterTotal, rounds>>

(* scrollAdvanced resets the stall count without new rows. *)
ScrollAdvanced ==
  /\ pc = "endAfter" /\ afterTotal <= parsed /\ ~(parsed = afterTotal /\ Ended(rendered))
  /\ unchanged' = 0 /\ pc' = "read"
  /\ UNCHANGED <<served, inFlight, nodeSeen, processed, rendered, parsed,
                 afterTotal, rounds, outcome>>

Done == pc = "done" /\ UNCHANGED vars

Next ==
  \/ Receive \/ SeeInNode \/ Inspect \/ Render
  \/ ReadRows \/ FlushBeforeEnd \/ CheckEnd \/ FlushAfter \/ CountAfter
  \/ EndAfter \/ ScrollAdvanced \/ Done

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK ==
  /\ served \in 0..N /\ nodeSeen \in 0..N /\ processed \in 0..N
  /\ rendered \in 0..N /\ parsed \in 0..N /\ afterTotal \in 0..N
  /\ processed <= nodeSeen /\ nodeSeen <= served /\ rendered <= served
  /\ inFlight \in BOOLEAN /\ rounds \in 0..MaxRounds /\ unchanged \in 0..2
  /\ outcome \in {"running", "complete", "stalled", "scroll-budget"}

(* The promise. *)
CompleteMeansEveryRowRead == outcome = "complete" => parsed = N

(* Sanity: a complete walk is reachable. Checked as an invariant that must FAIL. *)
NeverComplete == outcome # "complete"
=============================================================================
