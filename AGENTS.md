# AGENTS.md: working on Panelkeeper

Instructions for AI coding agents (Claude Code reads them through `CLAUDE.md`). People can read
them too; [CONTRIBUTING.md](CONTRIBUTING.md) says the same things for humans.

Panelkeeper is a self-hosted system for managing wall-mounted tablet kiosks: a controller in Docker,
an agent on each tablet (Linux or Android), and a Homey app. The design in `docs/` is the source of
truth. Read [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md) and the parts of `docs/` that
your change touches before you write code.

## Where things are

| Folder                | What                                                   | Design doc                                                   |
| --------------------- | ------------------------------------------------------ | ------------------------------------------------------------ |
| `controller/`         | REST/SSE API, agent hub, admin UI (`src/ui/static/`)   | [docs/03-controller.md](docs/03-controller.md)               |
| `packages/protocol/`  | Wire protocol: types, JSON Schemas, defaults           | [docs/02-protocol.md](docs/02-protocol.md)                   |
| `packages/agent-core/`| The protocol half of an agent (Linux agent, simulator) | [docs/02-protocol.md](docs/02-protocol.md)                   |
| `packages/detect/`    | Person detection (YOLOX-Nano, ONNX Runtime)            | [docs/03-controller.md](docs/03-controller.md) Decision 24   |
| `agent-linux/`        | Linux agent (Node.js); release scripts                 | [docs/04-agent-linux.md](docs/04-agent-linux.md)             |
| `installer-linux/`    | Ubuntu autoinstall builder, VM test, tablet `rootfs/`  | [docs/04-agent-linux.md](docs/04-agent-linux.md)             |
| `agent-android/`      | Kotlin device-owner kiosk app (Gradle)                 | [docs/05-agent-android.md](docs/05-agent-android.md)         |
| `homey-app/`          | Homey SDK v3 app                                       | [docs/06-homey-app.md](docs/06-homey-app.md)                 |
| `tools/tablets/`      | The tablet tool: signs tablet software, builds the USB installer | [docs/03-controller.md](docs/03-controller.md) Decision 41 |
| `tools/simulator/`    | Fake tablets; the main integration-test harness        | [docs/01-architecture.md](docs/01-architecture.md)           |
| `deploy/`             | Compose files (one with HTTPS), settings templates, guides | [deploy/README.md](deploy/README.md)                         |
| `website/`            | The project's website                                  | [website/README.md](website/README.md)                       |

The look and the words of everything people see: [docs/design.md](docs/design.md).

## Commands

```sh
corepack enable && pnpm install   # once; on Windows use `corepack pnpm …` if pnpm isn't on the PATH
pnpm demo                         # controller + 3 simulated tablets at http://127.0.0.1:8470, password panelkeeper
pnpm check                        # typecheck, lint, format check, all Vitest tests: what CI runs
pnpm vitest run controller/test/ui.test.ts   # one test file
pnpm gen:schemas                  # after changing protocol types; CI fails if the schemas are stale
pnpm site                         # the website at http://127.0.0.1:8480
pnpm sim --controller <url> --count 3 --platform linux --enroll <token>   # fake tablets against any controller
```

The TypeScript runs from source with Node's type stripping (`node --conditions=panelkeeper-source
…`), in Docker too; `tsc -b` only type-checks. There is no build step to forget.

Other parts (each needs more than Node, so don't assume they run where you are):

| Part             | Check                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------- |
| Android app      | `cd agent-android && ./gradlew :core:test ktlintCheck :app:assembleDebug` (JDK 17+, Android SDK via `ANDROID_HOME` or `local.properties`) |
| Linux installer  | `python3 -m unittest discover -s installer-linux/test`; `installer-linux/test-vm.sh` (Linux/WSL2, QEMU with KVM) |
| Homey app        | `cd homey-app && homey app validate --level publish`; its tests run in `pnpm test`          |
| Controller image | `docker build -t panelkeeper . && controller/scripts/smoke-test-image.sh panelkeeper`       |
| Tablet tool image | `tools/tablets/software.sh`, then `docker build` as `tools/tablets/Dockerfile` says, and `tools/tablets/smoke-test.sh` |
| Person detection, video | Vitest needs `ffmpeg` on the PATH                                                    |

On a Linux x64 build box, `.buildbox/setup.sh` downloads all of these but Docker and KVM (Node from
`.nvmrc`, Python 3.12, ffmpeg, shellcheck, JDK 17, the Android SDK) to `~/.local/panelkeeper`, puts
them on Claude Code's PATH through `.claude/settings.local.json`, and runs `pnpm install`.

To see an admin UI change, run `pnpm demo` and open it in a browser; check a phone width (390 px)
too ([docs/design.md](docs/design.md) §4).

## How to work

- Work is tracked in GitHub issues. Agree on the approach in the issue before a large change.
- Start every change by writing or updating tests, then implement.
- When the design is ambiguous, pick the simplest option that keeps the protocol stable, write the
  decision at the end of the relevant doc's `### Decisions` list, and carry on. Ask the maintainer
  only about things that are expensive to undo.
- A decision says what is so and why, not how it came about: no "before this", "since then", dates
  or debugging stories (those belong in commit messages and the changelog). Never renumber: code
  cites decisions by number. When a change alters a decision, rewrite it to the current state; when
  one is replaced, shorten it to one line that points to the decision that replaced it.
- If implementation shows a doc is wrong, fix the doc in the same commit as the code. That includes
  the guides (`docs/getting-started.md`, `deploy/`, the part READMEs) and the screenshots in
  `docs/images/` when a page they show changes ([docs/images/README.md](docs/images/README.md)).
- The wire protocol lives in `packages/protocol`. Every change to it must update
  `docs/02-protocol.md` and the JSON Schemas (`pnpm gen:schemas`), and bump `PROTOCOL_VERSION` when
  it breaks compatibility. Every JSON block in `docs/02-protocol.md` needs an
  `<!-- example: <schema> -->` comment: a test validates it.
- Text people see says *panel*, *setup code*, *Add a panel* and *Remove*; the API, protocol and code
  keep *device*, *enrollment token*, *enroll* and *revoke* ([docs/design.md](docs/design.md) §7).
- User-facing changes get a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).

## Tech defaults

- TypeScript (strict) on Node.js 24 LTS for the controller, Linux agent, simulator and protocol.
  The Homey app runs on whatever Node version Homey firmware provides. pnpm workspaces.
- Prefer Node built-ins (`node:sqlite`, Node's Ed25519) over packages.
- Sign-in (the admin login, sessions, API and enrollment tokens) uses
  [keeperkit](https://github.com/thomassidor/keeperkit), shared with the project's other apps
  (`docs/03-controller.md` Decision 39). Improve it there rather than working around it here.
- Kotlin + Gradle (Kotlin DSL) for the Android agent. No Jetpack Compose; plain Views are fine for a
  WebView kiosk.
- Testing: Vitest for TypeScript, JUnit for Kotlin. The simulator in `tools/simulator` is the main
  integration-test harness.
- Lint/format: ESLint + Prettier (Markdown is left out of Prettier on purpose); ktlint.
- Keep dependencies few and boring. Each new dependency needs one line of justification in the
  PR/commit message.

## Hard rules

- **Never commit secrets.** Wi-Fi passwords, enrollment tokens, API tokens and signing keys live in
  `.env` / `secrets/` files that are gitignored. Provide `*.example` files instead.
- **Never commit anything personal**: real domains, IP subnets, Wi-Fi names, computer names, email
  addresses. Use `example.com` names and placeholders.
- **Never run destructive commands against real hardware** (flashing, wiping disks,
  `dpm set-device-owner`, factory resets) yourself. Produce scripts and step-by-step instructions;
  a person runs them.
- The Linux autoinstall must pass the QEMU VM test (`installer-linux/test-vm.sh`, a full run, not
  `--saved`) before anyone puts it on a USB stick (see `docs/04-agent-linux.md`). A release is only
  published if it passes, so its unchanged installer, as the tablet tool builds it, needs no run of
  your own. Anything you changed does.
- Remote shell execution (`system.exec`) stays disabled unless the device config explicitly enables
  it, and only the admin session may enable or send it.
- Devices only make outbound connections to the controller. Do not add listening ports on devices
  except localhost-only ones.
- Every installation signs its own updates: never commit or build in a public key, and never
  default `PK_ARTIFACT_PUBLIC_KEY`.

## Commits

Small commits, one concern each, Conventional Commits style (`feat(controller): …`,
`fix(agent-linux): …`, `docs: …`). Pull requests follow
[.github/pull_request_template.md](.github/pull_request_template.md).
