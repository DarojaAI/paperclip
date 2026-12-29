# Postmortem: Paperclip server EPIPE crash and project-tools 500s (2026-12-17)

Severity: SEV2 (assigned in this postmortem; none was declared at the time). Card: DAR-5484. Blameless.

## Impact
- paperclip.service exited status=1 at 00:05:08 UTC and was restarted at 00:05:11.
- 14 runs on 11 agents were marked process_lost (00:05:26-29).
- POST /api/mcp/project-tools returned 500 on every call from about 00:04:41 to 00:05:06. Later 500s were reported on 12-17 (DAR-6248).

## Timeline (UTC)
- 12-17 00:04:41 project-tools 500s start. 00:05:08 crash.
- 12-18 14:34 PR 18 (socket error listeners) opened; 22:01 merged to fork master.
- 12-19 05:45 PR 87 (port to the 1117 line) merged.
- 12-21 04:38 PR 60 (zod dedupe) merged to daroja/v2026.1207.0. PR 86 (EPIPE port) was open and deferred.
- 12-21 to 12-24 runs without own credentials could not record a disposition; the card went to blocked repeatedly.
- 12-28 14:03 date of install 69d4fea6f430 (2026.1207.0+daroja.15).
- 12-29 07:22 fix verified on the running build.

## Root cause
- Crash: Node pipe() re-emits a destination error when the destination has no other error listener. DAR-6531 traced this to three ssh/tar pipe sites in adapter-utils. The journal stack had no application frame, so the attribution is by code analysis, not by reproduction.
- 500s: zod JSON-schema conversion type_error; fixed by removing the nested zod copy (PR 60).
- That the 500 retry flood triggered the EPIPE is likely but not proven.

## What fixed it
2026.1207.0+daroja.15, commit 69d4fea6f430.

## Verification (2026-12-29, run d88471fc)
- Installed adapter-utils ssh.js has error listeners on the pipe destinations (lines 558, 698, 839, 1567, 1667).
- tools/list: HTTP 200, 5 tools, create_project schema type object. server/discover: HTTP 200 with JSON-RPC -32601 (no 500).
- Journal since 12-28 00:00: 0 unhandled error events, 0 write EPIPE, 0 project-tools 500s.
- Limits: the only project-tools log line in that window was the probe. No disconnect test was run on prod. The GitHub state of PR 86 was not read.

## Test gap?
Yes. Follow-up: DAR-9023.

## Follow-ups
- DAR-9023 (test_architect): release-gate checks.
- DAR-2340: zod duplicate check in the build (still blocked).
- DAR-9024 (paperclip_fork_engineer): land this file in the repo.
- Separate incident work: OOM kills (DAR-6644).

## LESSON
- Tried: waited for a named PR (86) to merge and deploy.
- Broke: the card stayed open and bounced to blocked; the .pipe() audit (DAR-5705) scanned only server/dist and missed adapter-utils.
- Changed: verify the fix in the installed code and live behaviour, not only PR state; audit every in-process package.
- Evidence: this document, Verification section.
