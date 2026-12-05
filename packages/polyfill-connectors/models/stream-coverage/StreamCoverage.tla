---- MODULE StreamCoverage ----
EXTENDS Integers, Sequences, FiniteSets
CONSTANTS Old, Case
VARIABLES req, refresh, declaredClear, host, messages, done

Requests == {"whole", "since", "until", "resources", "fields", "duplicate", "unknown", "private", "lagging-page"}
Hosts == {"phone", "desktop"}
Counts == {-2, -1, 0, 1, 2}
Report(c, k, g) == [event |-> "report", considered |-> c, covered |-> k, gap |-> g]
Event(e) == [event |-> e, considered |-> 0, covered |-> 0, gap |-> "none"]
Events == {Event(e): e \in {"row", "state", "skip", "shape", "gap"}}
          \union {Report(c,k,g): c,k \in Counts, g \in {"none", "gap", "invalid"}}
          \union {[Report(c,c,"none") EXCEPT !.event = "detail"]: c \in 0..2}

Reports(m) == SelectSeq(m, LAMBDA e: e.event \in {"report", "detail"})
Has(m, a) == \E i \in DOMAIN m: m[i].event = a
Rows(m) == Len(SelectSeq(m, LAMBDA e: e.event = "row"))
Canonical(r, m) ==
    /\ r.considered \in 0..2
    /\ r.covered = r.considered
    /\ r.gap = "none"
    /\ r.considered = Rows(m)
Valid(m) == IF Len(Reports(m)) = 1 THEN Reports(m)[1].event = "report" /\ Canonical(Reports(m)[1], m) ELSE FALSE
NoSkip(m) == ~Has(m, "skip") /\ ~Has(m, "gap")
Unbounded == req = "whole"
NewVerdict(m) == Unbounded /\ NoSkip(m) /\ Valid(m)

OldInvalid(r) ==
    \/ r.considered \notin 0..2
    \/ r.covered \notin 0..2
    \/ (Case # "earlier-malformed" /\ r.gap # "none")
    \/ IF r.considered \in 0..2 /\ r.covered \in 0..2 THEN r.covered < r.considered ELSE FALSE
OldBound(h) == Case # "earlier-bound" /\ (req \in {"since", "until", "resources", "fields"} \/ (req = "duplicate" /\ h = "phone"))
OldVerdict(h, m) ==
    LET reports == Reports(m)
        whole == IF Len(reports) > 0 THEN Canonical(reports[Len(reports)], m) ELSE FALSE
    IN /\ NoSkip(m)
       /\ (h = "desktop" \/ ~Has(m, "shape"))
       /\ \A i \in DOMAIN reports: ~OldInvalid(reports[i])
       /\ (~(refresh \/ declaredClear) \/ (~OldBound(h) /\ (Rows(m) > 0 \/ (refresh /\ whole))))
Verdict(h, m) == IF Old THEN OldVerdict(h, m) ELSE NewVerdict(m)

CaseInput ==
 CASE Case = "private" -> req = "private" /\ refresh
 [] Case = "late-dom" -> req = "lagging-page" /\ refresh
 [] Case = "legacy-window-report" -> req = "whole" /\ refresh
 [] Case = "earlier-malformed" -> req = "whole" /\ refresh
 [] Case = "incremental" -> req = "since" /\ ~refresh /\ ~declaredClear
 [] Case = "empty" -> req = "whole" /\ ~refresh /\ declaredClear
 [] Case = "shape" -> req = "whole" /\ refresh
 [] Case = "counts" -> req = "whole" /\ refresh
 [] Case = "duplicate" -> req = "duplicate" /\ refresh
 [] Case = "unknown" -> req = "unknown" /\ ~refresh /\ ~declaredClear
 [] Case = "earlier-bound" -> req = "until" /\ refresh
 [] OTHER -> TRUE
Init ==
    /\ req \in Requests
    /\ refresh \in BOOLEAN
    /\ declaredClear \in BOOLEAN
    /\ host \in Hosts
    /\ CaseInput
    /\ messages = <<>>
    /\ done = FALSE
\* A private bound emits no whole-stream claim. Neither host can inspect it.
Receive(e) ==
    /\ ~done /\ Len(messages) < 2
    /\ req \notin {"private", "lagging-page"} \/ e.event # "report"
    /\ messages' = Append(messages, e)
    /\ UNCHANGED <<req, refresh, declaredClear, host, done>>
Finish ==
    /\ ~done
    /\ done' = TRUE
    /\ UNCHANGED <<req, refresh, declaredClear, host, messages>>
Next == Finish \/ \E e \in Events: Receive(e)
TypeOK == req \in Requests /\ host \in Hosts /\ done \in BOOLEAN /\ Len(messages) \in 0..2 /\ \A i \in DOMAIN messages: messages[i] \in Events
Sound == ~done \/ (Verdict(host, messages) => Unbounded /\ NoSkip(messages) /\ Valid(messages))
Parity == ~done \/ Verdict("phone", messages) = Verdict("desktop", messages)
Complete == ~done \/ (Unbounded /\ NoSkip(messages) /\ Valid(messages) => Verdict(host, messages))
\* Separate old configurations to expose specific historical traces.
Regression ==
    ~done \/
    CASE Case = "empty" -> ~Valid(messages) \/ Rows(messages) # 0 \/ Verdict(host, messages)
    [] Case = "shape" -> ~Has(messages,"shape") \/ ~Valid(messages) \/ Verdict("phone",messages) = Verdict("desktop",messages)
    [] Case = "late-dom" -> ~Has(messages, "state") \/ Rows(messages) # 1 \/ ~Verdict(host,messages)
    [] Case = "legacy-window-report" -> ~(Reports(messages) = <<[Report(1,1,"none") EXCEPT !.event = "detail"]>> /\ Rows(messages) = 1) \/ ~Verdict(host,messages)
    [] Case = "earlier-malformed" -> ~(Reports(messages) = <<Report(1,1,"invalid")>> /\ Rows(messages) = 1) \/ ~Verdict(host,messages)
    [] Case = "counts" -> ~ (Reports(messages) = <<Report(1,2,"none")>> /\ Rows(messages) = 1) \/ ~Verdict(host,messages)
    [] Case = "earlier-bound" -> Rows(messages) # 1 \/ ~Verdict(host,messages)
    [] OTHER -> ~Verdict(host,messages)
====
