# Docs

- [schema.md](schema.md) — the wire protocol: envelope, join keys, every event type, the
  digest contract, privacy and damage reporting
- [versioning.md](versioning.md) — wire / package / source versions, bump criteria, release
  checklist
- [verification.md](verification.md) — what a real pi session covered, what the stubs could
  not prove, and the platform matrix
- [decisions/有效决策主表.md](decisions/有效决策主表.md) — the decision log owned by this repo
  (`ADR-WF` 3 items, migrated from the platform master table on 2026-11-30; cross-repo source
  pointers are plain text, not links)

The machine-readable form of the protocol is
[`schemas/workfeed-event-v1.schema.json`](../schemas/workfeed-event-v1.schema.json);
`test/schema-docs.test.mjs` fails when it and `schema.md` disagree.
