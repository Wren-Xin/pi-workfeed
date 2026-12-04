# Security Policy

`pi-workfeed` is a local extension for the [pi](https://pi.dev) coding agent. It runs
inside the trust boundary of the user account that started pi. It has no sandbox, no
service, and no network surface of its own: it writes local JSONL logs and a derived
digest, and exposes one local tool (`workfeed_todo`).

## Trust boundary

- This package runs with the privileges of the pi process and the user account. It
  does not isolate, contain, or elevate anything.
- Anything that can write to `~/.pi/agent/settings.json`, `AGENTS.md`, workspace files,
  shells, or an installed extension/skill can already influence the agent. A report
  that assumes such local write access is not a vulnerability in this package unless
  it shows this package granting that access or crossing an operating-system privilege
  boundary.
- Prompt injection through untrusted repositories, instructions embedded in files,
  or user-installed extensions/skills is out of scope — the same boundary pi itself
  documents for the host agent.

## What the logs contain

The journal records prompt text and tool output **by default** under
`~/.pi/agent/logs/<date>/`. This is a deliberate design choice: the log is the evidence
base for answering "where did the time go". It is also sensitive data.

- `write` / `edit` file bodies are never recorded — only byte counts.
- Redaction of credential-shaped strings is **best effort**, not a guarantee. It covers
  common shapes (`--token …`, `Authorization:`, `API_KEY=`, `sk-`, `AKIA`, JWT, PEM,
  `curl -u`, `DATABASE_URL=`, `scheme://user:pw@host`) but a secret that reads like an
  ordinary word will survive.
- Logs are written `0600` in a `0700` directory (best effort on Windows, which has no
  POSIX modes). Treat the log directory as sensitive even in metadata-only mode: tool
  names, paths and durations are still revealing.
- `PI_WORKFEED_CONTENT=0` keeps metadata only — no prompt text, no tool output, no
  command text, no todo text; paths are reduced to their last segment.
- `PI_WORKFEED_ARGS` controls the argument channel independently: `full`, `redacted`
  (default), `shape`, `off`. Values are scrubbed in every mode, including `full`.
- Logs stay local. This package never uploads, syncs, or transmits them.

The full per-channel table is in [README §Privacy](https://github.com/Wren-Xin/pi-workfeed/blob/main/README.md#privacy).

## Scope

In scope:

- the published package — its extensions, docs and machine schema;
- a documented redaction rule that is silently bypassed;
- a path-traversal or permission flaw in log writing;
- content being written to the wire despite `PI_WORKFEED_CONTENT=0`;
- an installed package whose contents differ from the tagged commit.

Out of scope:

- vulnerabilities in pi itself, or in other extensions and skills;
- risks from working in an untrusted repository, or from installing untrusted
  extensions/skills/packages;
- prompt injection, and malicious model output;
- secrets that the user or a third party placed into prompts or tool output;
- local write access to `~/.pi`, the workspace, or shell configuration;
- issues caused by intentionally weakened user configuration;
- denial-of-service claims that require trusted local input or configuration.

## Reporting a vulnerability

Report privately through GitHub's **Security → Report a vulnerability** for this
repository (Security Advisories). If that entry is not available, contact the
maintainer on GitHub (`Wren-Xin`) instead of opening a public issue. Do not post
credentials, secrets, or raw logs in a public issue or Discussion.

Include:

- affected package version, commit SHA, and configuration (`PI_WORKFEED_*` variables);
- which boundary is crossed and what an attacker gains;
- steps to reproduce or a proof of concept against the latest release;
- any known mitigation.

Reports are reviewed and disclosure is coordinated with the reporter. The most useful
reports show a reproducible bypass of a boundary this policy actually claims — not
expected local-agent behaviour.

## 中文摘要

本项目是 pi 的本地扩展，与用户账户同一信任边界，不做沙箱、不联网。日志**默认记录提示词与工具输出**，落在 `~/.pi/agent/logs/<date>/`：文件内容（write/edit 正文）从不记录，密钥脱敏是尽力而为，文件按 `0600`／目录 `0700` 写入（Windows 尽力）。`PI_WORKFEED_CONTENT=0` 只留元数据，`PI_WORKFEED_ARGS` 独立控制参数通道。日志只在本机，请当作敏感数据。安全漏洞请走 GitHub 私有漏洞报告或私信维护者，不要开公开 issue。
