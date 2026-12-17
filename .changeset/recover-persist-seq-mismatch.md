---
"@s2-dev/resumable-stream": patch
---

Recover when a connection drops after S2 stores an append but before its reply arrives, including on the terminal fence, instead of ending the generation with an error or leaving readers waiting for a terminal fence. Only appends the SDK reports as indefinite are recovered; a definite sequence-number mismatch still fails.
