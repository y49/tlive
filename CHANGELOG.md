# Changelog

## [5.3.6](https://github.com/y49/tlive/compare/v5.3.5...v5.3.6) (2026-12-25)


### Bug Fixes

* **desktop:** make Windows toasts appear, without flashing a console window ([#117](https://github.com/y49/tlive/issues/117)) ([1cb8c8b](https://github.com/y49/tlive/commit/1cb8c8bfbae94ddd8eb870bb169082299b5304dd))

## [5.3.5](https://github.com/y49/tlive/compare/v5.3.4...v5.3.5) (2026-12-25)


### Bug Fixes

* **desktop:** escape every PowerShell single-quote variant in Windows toasts ([#115](https://github.com/y49/tlive/issues/115)) ([9c08bc7](https://github.com/y49/tlive/commit/9c08bc7df6e9084896486697e15afa9cd7157a54))

## [5.3.4](https://github.com/y49/tlive/compare/v5.3.3...v5.3.4) (2026-12-21)


### Bug Fixes

* stop /safe from allowing tools it cannot vet, and settle Codex approvals one by one ([#113](https://github.com/y49/tlive/issues/113)) ([cad3bfa](https://github.com/y49/tlive/commit/cad3bfaab90b13993723d4106d6ed4e9b2d50bac))

## [5.3.3](https://github.com/y49/tlive/compare/v5.3.2...v5.3.3) (2026-10-29)


### Bug Fixes

* **feishu:** match allowedSenders by open_id and fix the chatId setup guidance ([#109](https://github.com/y49/tlive/issues/109)) ([85bd04f](https://github.com/y49/tlive/commit/85bd04f18c430a5b827cc69f4a8067b41d224f51))
* **feishu:** strip the leading [@mention](https://github.com/mention) placeholder so group commands parse ([#105](https://github.com/y49/tlive/issues/105)) ([29a9b9a](https://github.com/y49/tlive/commit/29a9b9a8da2d13eb50fe1c9c20f56b0596d643a4))

## [5.3.2](https://github.com/y49/tlive/compare/v5.3.1...v5.3.2) (2026-10-14)


### Bug Fixes

* a newer finished turn supersedes the older one's grace ([#101](https://github.com/y49/tlive/issues/101)) ([62368dd](https://github.com/y49/tlive/commit/62368ddc3af0be740b5471d61bb351d8556790a0))
* **codex:** subscribe to a thread without hydrating its history ([#103](https://github.com/y49/tlive/issues/103)) ([86ae5db](https://github.com/y49/tlive/commit/86ae5dbe307e05b875919a000e1de6f33da178be))
* leave headless runs to Claude Code on the full rung ([#102](https://github.com/y49/tlive/issues/102)) ([bc34883](https://github.com/y49/tlive/commit/bc3488365bed37f5cf9cf0e69eb425633f47548d))
* report completion after remote Claude continuation ([#98](https://github.com/y49/tlive/issues/98)) ([b699542](https://github.com/y49/tlive/commit/b699542241138ee50a6dae81d3f42a6ac0c3763a))

## [5.3.1](https://github.com/y49/tlive/compare/v5.3.0...v5.3.1) (2026-09-02)


### Bug Fixes

* one report per dead session, however many agents died with it ([#93](https://github.com/y49/tlive/issues/93)) ([9111b68](https://github.com/y49/tlive/commit/9111b6842527df3ccf1d558ba3bc923f23dc5f1f))
* tell the desktop about every dead turn, and end the episode only on proof ([#96](https://github.com/y49/tlive/issues/96)) ([a2c5834](https://github.com/y49/tlive/commit/a2c58345d147cbf24ac7abf617193b84dd404d33))

## [5.3.0](https://github.com/y49/tlive/compare/v5.2.0...v5.3.0) (2026-08-21)


### Features

* **codex:** answer file-change approvals, with the real diff on the card ([#90](https://github.com/y49/tlive/issues/90)) ([9e47bbe](https://github.com/y49/tlive/commit/9e47bbec1383d0bca178d4ec051b32a19aaeaac1))
* treat a parked run as waiting, and stop a question card carrying an approve badge ([#91](https://github.com/y49/tlive/issues/91)) ([17499f5](https://github.com/y49/tlive/commit/17499f5f1116c194ad4564d32be43f97b5b92b40))


### Bug Fixes

* **codex:** wait out the same silence before reporting a dead turn ([#89](https://github.com/y49/tlive/issues/89)) ([eadcdc1](https://github.com/y49/tlive/commit/eadcdc1287b20b032312ed6761948b434314452e))

## [5.2.0](https://github.com/y49/tlive/compare/v5.1.0...v5.2.0) (2026-08-20)


### Features

* let silence decide what reaches IM, and stop relaying restatements ([#87](https://github.com/y49/tlive/issues/87)) ([1707762](https://github.com/y49/tlive/commit/1707762c9208b3abe860828c143472e4b55b0c52))
* recognise the other notification types that mean someone is stuck ([#86](https://github.com/y49/tlive/issues/86)) ([563eba3](https://github.com/y49/tlive/commit/563eba32b358cfb4b350495114384a188f432096))

## [5.1.0](https://github.com/y49/tlive/compare/v5.0.1...v5.1.0) (2026-08-20)


### Features

* report what actually failed, on both vendors ([#84](https://github.com/y49/tlive/issues/84)) ([5c0c1c8](https://github.com/y49/tlive/commit/5c0c1c8f6b9c8092228e8fab78924701fd25a1b1))

## [5.0.1](https://github.com/y49/tlive/compare/v5.0.0...v5.0.1) (2026-08-18)


### Bug Fixes

* **codex:** keep the app-server shared, stop hijacking it, and report what it says ([#80](https://github.com/y49/tlive/issues/80)) ([1a12f5a](https://github.com/y49/tlive/commit/1a12f5abb86e4235d94866adf2e31114e141d7af))
* **codex:** let go of Codex threads that have gone quiet ([#82](https://github.com/y49/tlive/issues/82)) ([e49a822](https://github.com/y49/tlive/commit/e49a822e44dd8268d9124668688809f8724a16be))

## [5.0.0](https://github.com/y49/tlive/compare/v4.1.1...v5.0.0) (2026-08-14)


### ⚠ BREAKING CHANGES

* the desktop toast is no longer a single slot that updates and disappears when work is answered. Answered notifications stay in the notification centre until the OS ages them out or you clear them.

### Features

* one desktop notification per waiting thing ([#77](https://github.com/y49/tlive/issues/77)) ([ebdb456](https://github.com/y49/tlive/commit/ebdb45613cde43c9457dbfe46bbc4bcc84dbbea8))

## [4.1.1](https://github.com/y49/tlive/compare/v4.1.0...v4.1.1) (2026-08-11)


### Bug Fixes

* **sessions:** reap agent sessions killed without SessionEnd ([#75](https://github.com/y49/tlive/issues/75)) ([5ddf0ab](https://github.com/y49/tlive/commit/5ddf0abdd610534b0fa68d9adc0cd9aee72d8e8e))

## [4.1.0](https://github.com/y49/tlive/compare/v4.0.0...v4.1.0) (2026-08-04)


### Features

* **desktop:** drop the click promise, localize the toast ([#72](https://github.com/y49/tlive/issues/72)) ([788ed2d](https://github.com/y49/tlive/commit/788ed2d63d092e91f7a0f0b5b55840dea5e4f9cc))


### Bug Fixes

* **im:** put the seven Chinese reply strings back into English ([#73](https://github.com/y49/tlive/issues/73)) ([afd5168](https://github.com/y49/tlive/commit/afd51681d80f817c26bb8dd1057c8571e7335421))

## [4.0.0](https://github.com/y49/tlive/compare/v3.0.0...v4.0.0) (2026-08-04)


### ⚠ BREAKING CHANGES

* `tlive desktop on|off` and `approvals.desktopNotify` are removed. In notify mode the toast is the only push signal for a terminal-native dialog, so turning it off silenced a blocking prompt entirely. Use your OS's Do Not Disturb to silence temporarily, or `tlive mode off` to stop tlive entirely. A leftover config key is ignored, not an error.

### Features

* one delivery rule for notifications — blocking work only, on a surface you can act from ([#70](https://github.com/y49/tlive/issues/70)) ([79eb240](https://github.com/y49/tlive/commit/79eb24099459ca62894a658f0f1e0de04c5ba926))

## [3.0.0](https://github.com/y49/tlive/compare/v2.1.0...v3.0.0) (2026-07-30)


### ⚠ BREAKING CHANGES

* **mode:** approvals.holdSubagents is removed. Run `tlive mode all` to hold sub-agent approvals for a remote answer, and `tlive mode full` to go back. A stale key in config.json is ignored.

### Features

* **mode:** posture ladder off|notify|full|all, settable from IM ([#67](https://github.com/y49/tlive/issues/67)) ([5925c83](https://github.com/y49/tlive/commit/5925c83ab7e9c318edc8cb49c0661001a5ae5242))

## [2.1.0](https://github.com/y49/tlive/compare/v2.0.0...v2.1.0) (2026-07-29)


### Features

* **daemon:** log why each permission request was or wasn't held ([4ffac3f](https://github.com/y49/tlive/commit/4ffac3f94bd5c6b7375a2f69f5920feccbc799b1))


### Bug Fixes

* **permissions:** stop tlive from changing what CC asks, and from hiding why ([5523fef](https://github.com/y49/tlive/commit/5523fefad9f9f2531c81929d11bb1d0bff53efe7))
* **pty:** close the shadow-terminal lag so an attaching client loses no bytes ([ee2f6af](https://github.com/y49/tlive/commit/ee2f6af2e2feecba84194a19419ef640d7251ac1)), closes [#64](https://github.com/y49/tlive/issues/64)
* **pty:** guard node-pty's unlistened win32 conin socket, and harden Windows CI ([#63](https://github.com/y49/tlive/issues/63)) ([77f8535](https://github.com/y49/tlive/commit/77f85358880df10a163fa24277cd604e7c4088fb))

## [2.0.0](https://github.com/y49/tlive/compare/v2.0.0-beta.0...v2.0.0) (2026-07-27)


### Features

* **web:** answer AskUserQuestion from the dashboard ([#50](https://github.com/y49/tlive/issues/50)) ([#52](https://github.com/y49/tlive/issues/52)) ([69d0ea2](https://github.com/y49/tlive/commit/69d0ea2e098f1b8663868967b925a4bd3bc27ad0))


### Bug Fixes

* **ask:** answer every question in an AskUserQuestion batch, not just the first ([#54](https://github.com/y49/tlive/issues/54)) ([c2ff11a](https://github.com/y49/tlive/commit/c2ff11aa4248ccd1f172093690678a074638868a))
* **daemon:** don't process.exit from the shutdown safety-net under vitest ([#45](https://github.com/y49/tlive/issues/45)) ([e9a13d4](https://github.com/y49/tlive/commit/e9a13d4f350b8cd9520bddc2408509ead959cd9c))
* **daemon:** drain held IPC requests on shutdown (defer/null) ([#45](https://github.com/y49/tlive/issues/45)) ([9dbdbe3](https://github.com/y49/tlive/commit/9dbdbe3bce9e197e8f75d8d84e110bc8f59a5f62))
* **deps:** node-pty 1.2.0-beta.14 — ships the linux prebuilds 1.1.0 lacks ([#55](https://github.com/y49/tlive/issues/55)) ([672e568](https://github.com/y49/tlive/commit/672e568a6af233839d862968233eb306a56ac954))
* **ipc:** drain connections gracefully on close, destroy only stragglers ([#45](https://github.com/y49/tlive/issues/45)) ([eb08863](https://github.com/y49/tlive/commit/eb08863931ea804ed01f2255aab10e56552ebceb))
* **ipc:** flush replies (end + delay) before destroy on close ([#45](https://github.com/y49/tlive/issues/45)) ([b656b96](https://github.com/y49/tlive/commit/b656b9688fa68ad36bf59f3405cac634dc1c74ce))
* **ipc:** force-close in-flight connections on server shutdown ([#45](https://github.com/y49/tlive/issues/45)) ([0598a73](https://github.com/y49/tlive/commit/0598a7390545b0fd2d89c8d3c5d2f60544c2e541))
* **notify:** surface waiting permission prompts locally in notify mode ([#49](https://github.com/y49/tlive/issues/49)) ([#51](https://github.com/y49/tlive/issues/51)) ([df81b0a](https://github.com/y49/tlive/commit/df81b0af22a3a0f385b4e8d92fd9e8600b459889))
* **win:** root-fix Windows CI teardown flake + make Windows a hard gate ([#45](https://github.com/y49/tlive/issues/45)) ([2542986](https://github.com/y49/tlive/commit/25429861d5265e27f70768c8bfc0bf13ffb17cf6))


### Continuous Integration

* **release:** anchor release-please + target stable 2.0.0 + drop v1-era dead files ([#53](https://github.com/y49/tlive/issues/53)) ([3f6be98](https://github.com/y49/tlive/commit/3f6be987648e5a552aac8da501dc325bd7a6f584))

## Changelog

Generated by [release-please](https://github.com/googleapis/release-please)
from Conventional Commits — one section per released version. Don't hand-edit
it; write the commit subject you want to read here instead.

Everything before 2.0.0-beta.0, including the v0.x history and the narrative on
why v2 replaced the v1 SDK bridge, is frozen in
[`docs/changelog-archive.md`](docs/changelog-archive.md).
