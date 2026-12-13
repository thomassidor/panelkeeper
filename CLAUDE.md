# CLAUDE.md — working on Panelkeeper

Panelkeeper is a self-hosted system for managing wall-mounted tablet kiosks. The design in `docs/` is the source of truth. Read `README.md`, `CONTRIBUTING.md` and the relevant parts of `docs/` before writing code.

## How to work

- The milestones in `docs/07-roadmap.md` are done; new work is tracked in GitHub issues. Agree on the approach in the issue before a large change.
- Start every change by writing or updating tests, then implement.
- When the design is ambiguous, pick the simplest option that keeps the protocol stable, write the decision at the end of the relevant doc's `### Decisions` list (never renumber: code cites them by number), and carry on. Ask the maintainer only about things that are expensive to undo.
- If implementation shows a doc is wrong, fix the doc in the same commit as the code.
- The wire protocol lives in `packages/protocol`. Every change to it must update `docs/02-protocol.md` and bump `PROTOCOL_VERSION` when it breaks compatibility.

## Tech defaults

- TypeScript (strict) on Node.js 24 LTS for controller, Linux agent, simulator and protocol. The Homey app runs on whatever Node version Homey firmware provides. pnpm workspaces.
- Kotlin + Gradle (Kotlin DSL) for the Android agent. No Jetpack Compose needed; plain Views are fine for a WebView kiosk.
- Testing: Vitest for TypeScript, JUnit for Kotlin. The simulator in `tools/simulator` is the main integration-test harness.
- Lint/format: ESLint + Prettier; ktlint.
- Keep dependencies few and boring. Each new dependency needs one line of justification in the PR/commit message.

## Hard rules

- **Never commit secrets.** Wi-Fi passwords, enrollment tokens, API tokens and signing keys live in `.env` / `secrets/` files that are gitignored. Provide `*.example` files instead.
- **Never run destructive commands against real hardware** (flashing, wiping disks, `dpm set-device-owner`, factory resets) yourself. Produce scripts and step-by-step instructions; a person runs them.
- The Linux autoinstall must pass the QEMU VM test (`installer-linux/test-vm.sh`) before anyone puts it on a USB stick (see `docs/04-agent-linux.md`).
- Remote shell execution (`system.exec`) stays disabled unless the device config explicitly enables it, and only the admin session may enable or send it.
- Devices only make outbound connections to the controller. Do not add listening ports on devices except localhost-only ones.
- Every installation signs its own updates: never commit or build in a public key, and never default `PK_ARTIFACT_PUBLIC_KEY`.

## Commits

Small commits, one concern each, conventional-commit style (`feat(controller): …`).
