# Cross-Exchange Gap Trader

Two separated pieces:

| Folder | What it is |
| --- | --- |
| [`bot/`](bot/README.md) | The trading bot itself — LBank cycle runner, adapters, dashboards, strategy docs and saved research data. Runs on one machine/VPS with one signed-in Chrome session and one LBank account. |
| [`automation/`](automation/README.md) | The fleet layer — Kamatera provisioning, SSH agent transport, mailbox/signup automation, funding and profit-target halts. One controller manages many bot VPSes. |

Start with the README in whichever folder matches your task:

- Operating or developing the strategy: [`bot/README.md`](bot/README.md).
- Provisioning, funding, monitoring or retiring bot VPSes: [`automation/README.md`](automation/README.md).

The bot folder is self-contained and can run without the automation layer. The
automation folder drives the bot code in `bot/` (the controller bundles and
pushes it) but is not needed to trade manually.
