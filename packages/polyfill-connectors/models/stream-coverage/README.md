# Stream coverage model

A connector can send rows or a checkpoint before discovering that a stream is incomplete. The terminal result should name that stream as covered only when the connector reported a complete, unbounded read.

Run TLC with one job and two workers from this directory.

```sh
java -cp tla2tools.jar tlc2.TLC -workers 2 StreamCoverage
```

The model distinguishes explicit whole-stream attestations from generic detail receipts and explores both hosts, refresh modes, request bounds, and up to two protocol messages before DONE. Count -2 represents an ill-typed count. The private-bound and late-DOM cases model a collector that withholds a whole-stream claim. A runtime cannot verify a connector's private read or a false claim. Durable distinct-key validation is separate from this bounded model.

The current configuration checked 783312 distinct states. To reproduce the previous rule, set `Old = TRUE`, pick one of `private`, `incremental`, `empty`, `shape`, `counts`, `duplicate`, `unknown`, `earlier-bound`, `earlier-malformed`, `late-dom`, or `legacy-window-report` for `Case`, and replace the invariant list with `Regression`. Each case has a counterexample.
