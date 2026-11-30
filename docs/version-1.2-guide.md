# Version 1.2.0

This release combines the existing reliability update with the dashboard, scheduling, account-login and paper-comparison features described in the supplied conversation. The later VPS source files were not available in this workspace, so those later features were implemented against the supplied project rather than copied from the running VPS.

## Start with the new account

On Windows, double-click `START-NEW-ACCOUNT-WINDOWS.bat`. With Node.js already installed on Windows, macOS or Linux, run:

```sh
npm run account:login
```

This opens the dedicated Chrome profile and account-switch dashboard. The launcher never starts live trading. The account switch proceeds as follows:

1. Stop new entries and wait for the controlled runner to finish managing its positions.
2. Verify the old account has no positions or open orders. If another process owns the account or the check cannot be completed, the switch stays blocked with a status message.
3. Attempt the visible official LBank logout and bring up its login page. If the account menu or a confirmation requires your input, complete that step in the LBank window as directed by the dashboard. The program does not clear browser storage to simulate a logout.
4. Sign into the new account yourself. Return to the dashboard and click **I have signed in — verify account**. The verification runs in a fresh process, checks that the account differs from the previous account when its identity was available, and checks positions, orders and saved entry restrictions.
5. Review the status and press **Start live LBank bot** when ready. A verified new account receives a pending three-hour active period that begins with the next successful live Start.

If you already have the new dashboard open, use **Log out & use a new account** instead of relaunching. A failed or interrupted switch does not silently re-enable live Start. The program records a hashed account identifier for local coordination, not a password or a new set of credentials. Existing account-specific restrictions remain associated with their account.

This workflow runs on the machine where you open the ZIP. Creating this release did not log out or change the account in your Japan VPS browser.

## White dashboard

The LBank dashboard has a white background, blue primary actions and red Stop, Cancel and Idle controls. The layout adds account, schedule and paper-comparison panels while retaining existing live controls and journal views.

This is a full program upgrade, so installing it into a running older version requires the controlled stop and dashboard restart described below. Once this release is running, its stylesheet is read on each request; subsequent stylesheet-only edits can appear on browser refresh without restarting the runner.

The balance tile is labelled **LBank futures margin balance**. It shows a recorded futures margin reading and its timestamp, rather than claiming to show the total account assets or the current withdrawable balance. During an account switch the previous reading is hidden. After confirmation, only a reading associated with the confirmed account is eligible to appear. Other historical journal records remain available for review.

## Three active hours, then 20 active and 4 idle hours

The randomized schedule is enabled by default for this release. A new plan remains pending while the bot is stopped or starting. Once startup completes and the runner is ready, three continuous active hours begin. After that period, each consecutive 24-hour cycle contains exactly four randomly selected idle hourly slots and twenty active slots. Adjacent idle slots can form a longer idle window.

The cycles are anchored to the saved plan, not midnight. For example, a plan beginning with an active period at 14:12 JST starts its first 24-hour draw at 17:12 JST. The dashboard labels the saved windows in Tokyo time. The random plan and its seed are persisted locally, so restarts keep the same draw and elapsed time. A restart is not a new three-hour boost.

| Control | Effect |
| --- | --- |
| Use randomized hours | Select the saved random plan and clear a temporary override. A new plan starts immediately if the runner is ready, or waits for Start if stopped. |
| Active for the next 3 hours | While running, start a new three-hour active period and a subsequent random plan. While stopped, prepare three hours for the next Start. |
| Idle now | Temporarily block new entries, including during a three-hour active period. |
| Active now | Temporarily allow entries according to the existing override rules. It does not start a stopped runner or remove account restrictions. |
| Follow schedule | Clear the temporary override and follow the selected plan. |
| Use saved daily schedule | Turn off randomized hours and use the existing daily schedule. |
| Save schedule & follow | Save the alternative daily schedule, turn off randomized hours, and clear the temporary override. |

Idle windows affect new entries only. Open positions, close decisions, order reconciliation and normal stop management continue. Both gap and scheduled entries check entry eligibility before dispatch. A displayed active slot is the schedule's permission, not proof that the bot is running or that an order will be accepted.

The live strategy's signal threshold, entry and exit formulas, sizing, stop policies, cooldowns and scheduled major-trade selection were not changed by this release. No additional signal filter or automatic position-size reduction was applied. Changing entry hours can change the number and selection of trades; profit is not guaranteed.

## Three-hour paper comparison

Choose **Start 3-hour comparison** in the dashboard, or run:

```sh
npm run paper:compare
```

Defaults are 100 USDT notional per simulated trade, three hours accepting entries, and an assumed 0.06% fee on both entry and exit. The dashboard snapshots the current jump-threshold and major-entry-count settings into the paper run. The CLI uses its documented defaults unless options are supplied. These are simulation settings, not changes to the live bot.

Both versions use the same public market feed and fixed notional budget. One includes scheduled major entries, while the other only takes gap entries. Shared gap signals use consistent randomized policy draws. The versions have independent positions and cooldowns: a scheduled position can occupy one version while the other takes a gap opportunity, so the versions can legitimately end with different trades and trade counts.

The simulator uses the existing gap-signal and exit helpers, observed visible depth, contract precision and minimums. Contract rounding, price caps and insufficient visible depth can reduce the simulated fill below the budget. It charges the selected fee against each simulated filled notional. It does not model funding, actual exchange queue position, liquidation, venue rejection or real order latency. Displayed results are **after assumed trading fees**, not a verified exchange account profit figure.

After three hours, new paper entries stop. Existing paper positions continue their exit management, so completion can take longer than three hours. **Stop new paper entries** ends acquisition early and still drains open simulated positions. Missing data, processing failures and unresolved positions are reported explicitly instead of being counted as successful results. A paper result is a sample for review and does not automatically change the live strategy.

The public-data process does not import the authenticated broker, access the browser login or send real orders. Paper runs can operate alongside a live runner without changing its strategy or settings, though both processes consume local CPU, memory and bandwidth.

Each run writes a status file, a full JSON report, a readable text report and trade-by-trade JSONL records in its output directory. The dashboard exposes the saved report when available. CLI options are listed by:

```sh
npm run paper:compare -- --help
```

No three-hour forward market comparison was run to produce this release. Figures from the pasted earlier conversation have not been presented as new test results.

### Paper loss-limit experiment

The collapsible paper experiment uses a hypothetical balance, a close trigger at the first observed loss of 5% including assumed fees, and a ten-minute deadline. It uses a simulated BTC position while a paper comparison is collecting fresh data. It is separate from both comparison versions' scores.

This is **paper only**. There is no live button to deliberately lose 5–10% of the account. A loss trigger cannot force market prices to move against a position or guarantee its closing percentage; a simulated result can be a smaller loss, a larger loss, or a profit.

## Upgrade a running installation

1. In the old dashboard, click **Stop**. Wait for the runner to finish managing positions and verify no positions or open orders remain. Do not force-close the trading process while it is managing an exposure.
2. Keep the old folder as a backup and extract this ZIP into a new folder. Preserve your private `.env` settings and the configured runtime files. Do not include private files when sharing the project with anyone else.
3. Close the old dashboard server before starting the updated one. Keeping an old tab open does not replace its server code. If you retain its Chrome session, keep the same local debugging-port setting.
4. Use the new-account launcher to change accounts, or the ordinary launcher to keep the current login. Follow the displayed status and then manually press Start.

The package contains source, tests, launchers, documentation and the existing sanitized historical research archive. It excludes live credentials, browser profiles and current trading journals. Historical research files are reference material and are not a current account statement.

## Validation

See `RELEASE-VALIDATION.txt` for the exact offline test results and release checks. Automated tests cover schedule persistence, graceful account-switch sequencing, account identity checks, equal-size paper comparison, fee accounting and failure handling. No real orders, withdrawals or remote account login changes were performed to validate this release. The actual LBank page may require a manual logout or login step if its visible controls differ.
