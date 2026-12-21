# Run connector conformance

One command measures every published connector declaration in this repository
against the pinned suite. Fetch the suite at the pin in conformance/suite.env
(its fetch script installs dependencies and prints the suite package folder,
outside this checkout: the launcher's prepare refuses modified or untracked
files), then run it against this kit:

    product=/path/to/data-connectors
    suite="$(curl -fsSL "https://raw.githubusercontent.com/PDP-Connect/pdpp/$(sed -n 's/^PDPP_SUITE_COMMIT=//p' "$product/conformance/suite.env")/packages/conformance-suite/scripts/fetch.sh" | bash -s -- "$product/conformance/suite.env")"
    (cd "$suite" && node --import tsx src/cli.ts run --product "$product/conformance/v3" \
      --pin "product=$(git -C "$product" rev-parse HEAD)" \
      --executor suite --instances 4 --out /path/to/new-empty-dir)

Read run.json first (status, suite/product pins), then records.json (one row
per record: role, verdict, reasons). Exit 0 complete pass, 1 a record failed,
2 evidence incomplete, 64 contract refused, 70 launcher/product did not start
or result refused (run-command.md). Not-run/incomplete is not a pass; never
edit pins, subjects or expected results to turn a result green.
