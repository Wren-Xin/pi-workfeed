# Contributing

This is a small, single-maintainer package. Reports and patches are welcome. For
anything beyond a typo fix, open an issue first so the direction is agreed before code.

- **Bugs** — use the bug report template. Include the pi version, Node version and the
  `## data quality` block from the digest; that is what makes a report diagnosable.
- **Questions and ideas** — [Discussions](https://github.com/Wren-Xin/pi-workfeed/discussions).
- **Security** — see [SECURITY.md](https://github.com/Wren-Xin/pi-workfeed/blob/main/SECURITY.md).
  Report privately; never open a public issue for a vulnerability.

## Before a pull request

```bash
npm test
npm pack --dry-run
```

Both must pass. Notes on the things that are easy to get wrong:

- `test/run.mjs` holds a hardcoded suite list — register a new test file there or
  `npm test` will not run it.
- Three version declarations must agree: `package.json`, the top `CHANGELOG.md` entry,
  and the README roadmap's `(this)` line. `test/version.test.mjs` enforces this.
- Wire `v: 1` is frozen by a snapshot test. Adding a field or event type is a wire-version
  decision, not a patch; discuss it before writing code.
- The tarball ships an exact file set (`package.json` → `files`). No `test/`, no `bin`.
- Do not edit `CHANGELOG.md` — release notes are written by the maintainer.

The full rules, including the release checklist, are in
[docs/versioning.md](https://github.com/Wren-Xin/pi-workfeed/blob/main/docs/versioning.md).

## 中文摘要

单人维护的小项目。Bug 用 issue 模板（带 pi／Node 版本和 digest 的 `## data quality` 段）；问题与想法去 Discussions；安全问题走 SECURITY.md 的私有渠道，不开公开 issue。提 PR 前跑 `npm test` 和 `npm pack --dry-run`；新增测试文件必须在 `test/run.mjs` 登记；版本三处咬合、wire v1 冻结、包体清单精确——完整规矩见 `docs/versioning.md`。CHANGELOG 由维护者统一写。
