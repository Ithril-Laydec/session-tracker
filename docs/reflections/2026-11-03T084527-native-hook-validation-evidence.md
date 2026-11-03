# Ground client-hook regressions in native event ordering

- Kind: workflow
- Topic: native client adapter validation
- Context: Claude auto-archive and terminal exit output
- Likely authority: adapter test guidance

## Observation

Fixtures that already contain the final transcript when Stop begins can validate
an adapter while missing the client's actual persistence order. A plausible
schema correction is not sufficient evidence that a reported failure is fixed.

## Evidence

An initial correction handled an optional Stop field and passed its regression
suite, but the user reproduced the failure. An isolated native Claude run then
showed that Stop saw the previous assistant record while its payload already
contained the final marker. Running Stop asynchronously allowed the transcript
to flush and produced automatic archive, process exit and the resumable footer.
Native exit captures also exposed the trailing cursor cleanup and leading newline
that earlier terminal fixtures omitted. These behaviors now have regressions.

## Smallest improvement

For timing-sensitive adapter failures, record the observed native event order
before constructing the regression. Distinguish a supported schema edge case
from a reproduced root cause when reporting completion. Use isolated native
sessions when needed and allowed, then remove test sessions from user listings.

## Expected prevention

Reduce false completion claims and repeated user retries caused by fixtures
that assume the result they are intended to verify.

## Why deferred

The current adapter and footer defects are corrected and validated. Adding a
cross-adapter process checklist can be considered separately from this fix.
