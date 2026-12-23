# Contributing

Thanks for helping. Bug reports, hardware reports ("it works on my tablet", or what didn't) and
pull requests are all welcome. For a bigger change, open an issue first, so we can agree on the
approach before you spend time on it.

## Setting up

You need Node.js 24 and git. pnpm comes through Corepack:

```sh
corepack enable
pnpm install
pnpm demo        # a controller with simulated tablets, at http://127.0.0.1:8470
pnpm check       # typecheck, lint, format check and tests: what CI runs for TypeScript
```

`pnpm demo` prints the admin password and an API token. The person-detection and video tests need
`ffmpeg` on the PATH. CI also checks that the JSON Schemas match the protocol's types:
`pnpm gen:schemas` and commit what changes. On Windows, run `corepack pnpm …` if `pnpm` isn't on
the PATH.

Using an AI coding agent? [AGENTS.md](AGENTS.md) is written for it: the layout, the commands, and
the rules that matter most.

The other parts need more:

| Part | Needs | Check |
|---|---|---|
| Linux installer | Linux or WSL2 with `python3`, `python3-yaml`, `xorriso`; for the VM test also QEMU with KVM and OVMF | `python3 -m unittest discover -s installer-linux/test`, then `installer-linux/test-vm.sh` |
| Android app | JDK 17+, the Android SDK (`agent-android/README.md`) | `cd agent-android && ./gradlew :core:test ktlintCheck :app:assembleDebug` |
| Homey app | the Homey CLI (`npm i -g homey`) | `cd homey-app && homey app validate --level publish` |
| Controller image | Docker | `docker build -t panelkeeper .`, then `controller/scripts/smoke-test-image.sh panelkeeper` |
| Tablet tool image | Docker, and what the Android app needs | `tools/tablets/software.sh`, the `docker build` at the top of `tools/tablets/Dockerfile`, then `tools/tablets/smoke-test.sh` |
| Website | nothing more | `pnpm site` shows it at http://127.0.0.1:8480 ([website/README.md](website/README.md)) |

## How the project is organised

- `docs/` holds the design: architecture, protocol, and one document per part. Each ends with
  **Decisions**: what was chosen where the design left a choice, and why. When a change makes a
  document wrong, fix the document in the same pull request. Add a new decision at the end of its
  list, and say what is so and why, not how it came about. Don't renumber, since code comments
  refer to them by number: rewrite a decision a change alters, and shorten one that was replaced
  to a line pointing at its successor.
- `packages/protocol` is the wire protocol between controller and tablets. A change to it updates
  `docs/02-protocol.md` and the JSON Schemas (`pnpm gen:schemas`), and bumps `PROTOCOL_VERSION`
  if older agents or controllers would no longer understand it.
- `tools/simulator` runs fake tablets; most controller tests use it.
- `docs/images/` holds the screenshots in the guides, taken from `pnpm demo`. When a change alters
  a page they show, take them again ([docs/images/README.md](docs/images/README.md)).

## Pull requests

- Write or update the tests first, then the code.
- One concern per commit, in [Conventional Commits](https://www.conventionalcommits.org/) style:
  `feat(controller): …`, `fix(agent-linux): …`, `docs: …`.
- Keep dependencies few. Say in the pull request why a new one is needed.
- Never commit secrets: Wi-Fi passwords, enrollment tokens, API tokens and signing keys belong
  in the gitignored `.env` and `secrets/` files. Commit a `*.example` file instead.
- Devices only connect out to the controller; don't add network ports on them (localhost is
  fine). Remote commands (`system.exec`) stay off unless a device's config turns them on.
- An installer change must pass a full `installer-linux/test-vm.sh` run (not `--saved`) before
  anyone puts it on a USB stick; CI runs it too, and a release needs it to pass.
- Say in the pull request which hardware you tried a change on, if any; CI has none.

## Releases

All components share one version. To release one, a maintainer:

1. Sets the version in every workspace `package.json` that has one (not the root's),
   `homey-app/.homeycompose/app.json` (then runs `homey app validate` to regenerate `app.json`),
   `controller/src/version.ts`, `agent-linux/src/version.ts` and `baseVersion` in
   `agent-android/app/build.gradle.kts`. Runs `pnpm --filter @panelkeeper/agent-linux update-node`
   too, so the Linux agent bundles the newest Node 24 release. For a new minor version, also changes
   the image tags in `deploy/docker-compose.yml` and `deploy/https/docker-compose.yml`, the version in
   the README's status note and on the website (a test fails until they agree), and where
   `docs/getting-started.md` and `deploy/README.md` name it.
2. Moves the changes under a new heading `## [0.6.0] - <date>` in `CHANGELOG.md`, and adds its
   `[0.6.0]: …/releases/tag/v0.6.0` link at the bottom.
3. Tags the merged commit (`git tag v0.6.0 && git push origin v0.6.0`). The release workflow stops
   unless `controller/src/version.ts` and a `CHANGELOG.md` heading say that version; then it tests
   the controller image and the tablet tool on amd64 and arm64, installs the Linux installer in a VM,
   publishes both images, and makes the GitHub Release from the changelog. That takes about 20
   minutes.
   - The tool builds with the Ubuntu ISO in `installer-linux/ubuntu-iso.sha256`. Ubuntu removes an
     older one some time after a new point release, so take the newest line of its `SHA256SUMS`.
   - The images' `:0.6` and `:latest` tags and GitHub's *Latest* mark only move to a higher version
     than the published ones, so a patch for an older version can be released at any time.
   - GitHub runs the workflow as it is in the tagged commit: a patch that branches off 0.4.3 or
     earlier first needs `release.yml` and `.github/scripts/release-tags.sh` from `main`, or it does
     move them back.
4. Publishes the Homey app with `homey app publish`, after adding what's new for Homey users to
   `homey-app/.homeychangelog.json` under the version.

By contributing, you agree that your contribution is licensed under the Apache License 2.0
(`LICENSE`), like the rest of the project.

Security problems: see [SECURITY.md](SECURITY.md); please don't open a public issue for them.
