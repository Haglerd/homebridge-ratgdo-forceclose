# homebridge-ratgdo-forceclose

Homebridge plugin fork that adds a force-close switch to ratgdo accessories. Fork lives at `Haglerd/homebridge-ratgdo-forceclose`. **Not DaqsPickEm-related.**

> **🚫 NEVER push changes upstream unless the user explicitly says so.** All commits, branches, and PRs go to `Haglerd/homebridge-ratgdo-forceclose` only. Don't propose upstream PRs to `hjdhjd/homebridge-ratgdo` or any other upstream — even if the fix looks broadly useful. Default `--repo Haglerd/homebridge-ratgdo-forceclose` on every `gh pr create`.

## Stack

- **Plugin**: Node.js (TypeScript), runs inside Homebridge
- **Tests**: smoke tests under `tests/`
- **No private details in tracked files.** Hosts, logins, key names, LAN/Tailscale addresses, home-folder paths and email addresses go in the gitignored `.claude/pi.local` (`PI_SSH`, `PI_KEY`), never in a committed file, commit message, issue or PR. `tools/check-private-details.sh` runs in CI and before every publish, and the publish workflow fails if the package holds anything beyond the `files` list.
- **Pi deploy target**: Homebridge runs on Raspberry Pi (host and key in the gitignored `.claude/pi.local`; use `./tools/pi-ssh.sh`)

## Working rules

- PRs MUST target the fork: `gh pr create --repo Haglerd/homebridge-ratgdo-forceclose`. Never open against the upstream homebridge-ratgdo plugin.
- Bugs that also affect upstream stay in our fork only — no upstream contributions.
- Node version trap: user shell uses v22, Homebridge runs on v24. ABI-incompatible native modules will silently break — match the runtime version when testing locally.
