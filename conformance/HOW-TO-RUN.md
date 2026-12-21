# Run connector conformance

From a clean, committed checkout on Linux with Node 24 and the suite's dependency tools, select one published connector:

    product="$PWD"
    key=ical
    . "$product/conformance/suite.env"
    suite="$(curl -fsSL "https://raw.githubusercontent.com/PDP-Connect/pdpp/$PDPP_SUITE_COMMIT/packages/conformance-suite/scripts/fetch.sh" | bash -s -- "$product/conformance/suite.env")"
    kits="$(mktemp -d)"
    node "$product/conformance/v3/generate-kits.mjs" "$kits" "$key"
    (cd "$suite" && DATA_CONNECTORS_CHECKOUT="$product" node --import tsx src/cli.ts run \
      --product "$kits/$key" --pin "product=$(git -C "$product" rev-parse HEAD)" \
      --executor suite --suite-arg=--assessment-public --pass-env DATA_CONNECTORS_CHECKOUT --out "$kits/result")

CI checks each generated kit, then runs up to six batches with a separate output folder per connector. Its summary shows suite exit and Pass / Fail / Not run counts, plus connector names without fixtures and any lagging or shared published digest. Only iCal has a collecting fixture; the suite's iCal collect executor leaves its other roles not run. Read run.json and records.json for local runs; CI artifacts carry public assessment/record projections and a receipt, not private logs. Exit 1 is a measured failure, 2 is incomplete evidence, and 64 is intake refusal. None is a pass.

The CI gate compares each connector's public records with the reviewed `conformance/connector-baseline.json`. A missing or incomplete output, unexpected suite exit, missing baseline entry, lost pass (including a removed record), or new failure makes CI red. Known failures and evidence that remains not run are still shown, not counted as passes. The baseline keeps only each connector's passes and fails, because those are the only verdicts the rule reads.

To record or refresh the baseline, download and extract `connector-kits` and all `conformance-batch-*` artifacts from the **same trusted full run** into `kits` and `parts/conformance-batch-*` respectively. Run the command below (replace the example run ID), review the changes and existing failures, then move the file to `conformance/connector-baseline.json` and commit it. The recorder never overwrites a file or accepts partial results. Do not re-record from a pull request to hide an unexplained regression; CI never records baselines.

    node conformance/v3/measure-kits.mjs record-baseline kits parts connector-baseline.next.json 50728297055

For initial rollout, commit the recorded baseline with the gate; without it the check deliberately fails closed.
