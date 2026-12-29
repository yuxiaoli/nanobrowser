# Windows Native Messaging integration

Start at origin/develop dc7985ed7749e47cbe2b58838673e92a389b9a60. Keep local-only changes and unrelated branches separate.

1. Use the paired Helper and a distinct origin, profile, session and handshake for Nanobrowser.
2. Exercise the sidebar's existing agent and decisions through the local commands. Keep approvals in the panel.
3. Check routing, restart and task receipts in disposable profiles. Verify a real local model separately from scripted regression tests.
4. Review both PRs, recheck develop, run the applicable checks and package the matching revisions.

## 2026-12-29 · Provider configuration candidate

Base develop at 49a6d791a98d2b8815243526e13ed388119088a9. Keep this change on candidate/nanobrowser-config for joint Windows acceptance.

1. Extend protocol 1 capability negotiation for provider and model edits. Keep the existing model roles and browser-managed credentials.
2. Verify private token input, sanitized replies, endpoint and deletion guards and live Settings updates.
3. Compare the connected indicator with the installed OpenCLI popup. Use a dedicated Native Messaging registration, test profiles and a loopback fixture to check chat, task results, cancellation and reconciliation. Leave normal installations unchanged.
