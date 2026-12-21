# Four capture-dependent declaration records

Reviewed at Data Connectors `a14fa9a83e808827ba4ce307046f24efdd0d0b0d` and
PDPP suite `48475716870610f297347280e13f4f40814f4668`.
This is a source review, not a new conformance run.

| Record | Core | Owner | Disposition and smallest honest next input |
| --- | --- | --- | --- |
| 4.8-1 | 513, preferred names for upstream creation/modification timestamps | Connector author / source declarer | Keep `input:platformFieldNames`. Read independently observed upstream creation/modification fields for the same platform and stream, then compare them to the exact published declaration. A field key copied from the manifest is the thing being judged, not evidence of what the platform provided. |
| 5.6-4 | 877, flag for records that can contain data outside their consent-time value | Connector declaration publisher; AS warning is separate | YNAB `months` and `month_categories` lack the flag; correcting that manifest is the YNAB connector owner's change, not carried here. Keep `control:observedPeriodRecords` until a real synthetic producer capture plus independently returned owner read are tied to that exact published revision. |
| S12-2 | 2890, non-normative permission to model stable derived subsets | Declaration describes stable/versioned names; actual consent presentation is at the deployed AS | Needs a suite change, proposed to the suite separately: use the existing optional/uncovered permission convention rather than a connector measurement gap, and point to the AS for real UI observation. No Pass, no blanket reassignment of other source requirements, no assertion that the AS meets a duty. |
| S12-4-m | 2890, named derived streams preexist requests; no per-request names | Source declaration publisher, with the real serving integration providing observation | Keep `control:observedDerivedDeclarations`. Capture two independent completed requests against the same source and declaration revision plus the canonical published declaration. Derive the observed label from the real selection/output of each request, not from its manifest. If a connector has no such fixture, missing proof is not Pass or automatic Not applicable. |

## Capture contracts

**Timestamp naming.** The checked-in iCal calendar already has genuine fixture
event dates (`DTSTART`) and stamp metadata (`DTSTAMP`). Neither proves that
the upstream platform supplies a resource-created or resource-modified value.
For iCal, the smallest new sample is an exported event that actually contains
`CREATED` or `LAST-MODIFIED`, together with the authoritative mapping of
those fields to the creation/modification semantics the suite recognizes. For
a multi-stream connector, keep the observation attributed to its upstream
stream: a provider-wide union of aliases can otherwise accuse the wrong
declaration stream. Neither an empty list from missing input nor a list
synthesized from declared properties is evidence of absence.

**Period records.** YNAB's published 0.3.43 source lists a `month` match value
for budget-month aggregates and per-month category snapshots. The actual
producer copies aggregate budget activity and retains a category's own
`goal_creation_month` independently of that match anchor
(`connectors/ynab/index.ts:955–996,2304,2477`). The suite still needs a synthetic month with content independently known
to be outside its match value, the producer event and record identity, and
an actual matching owner-read page from a resource server serving that
same product/source/revision (see its `observedPeriodRecords` contract).
For an instant or ordinary calendar event, an end time or a label alone is
not evidence that a summarizer includes earlier observations.

Until the connector owner publishes a corrected manifest, the current
published record has not changed.

**Derived names.** The iCal collector can exercise a real native `events`
path but supplies neither a derived-stream variant nor a server serving
SourceDeclarations in two contexts. The generated kit's tiny health
responder is deliberately not such a server. Do not count two copies of
the same static JSON as independent reads; add the producer/integration
fixture that binds each context and observed derived output name to its
returned declaration. For genuinely native-only connectors, an explicit
future suite rule for verified absence needs its own proof and must not
hide the separate mandatory no-dynamic-names record.

## Separate release concern

[Run 50756522972, result job](https://github.com/PDP-Connect/data-connectors/actions/runs/50756522972/job/156627812097)
checked the synthetic merge of the pinned connector head. The six
measurement jobs finished successfully (513 pass, 0 fail, 556 not run). The
aggregate result job exited 70 because the suite pin changed: the stored
baseline comes from an earlier suite revision, so the comparison refuses
until a new baseline is recorded with the pin change.
