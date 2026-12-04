# Synthetic vault for the event-log backfill tests (obj 902189)

Made up for `services/memory-log/backfill/backfill.test.ts`. No real notes, people,
companies or credentials: every name is invented, every domain is `example.com` /
`example.test`, and the two secret-looking strings are placeholders the test
registers (or that the pattern redactor catches) so it can prove they never reach
the event log. The test copies this folder to a temp dir before it runs; it never
writes here.
