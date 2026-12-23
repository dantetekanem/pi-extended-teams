# pi-extended-teams

pi-extended-teams runs agents inside Pi, with four configurable tiers and a live view of their work. Optional external harnesses run in Herdr panes, or headless in the background outside Herdr. Agents have separate conversations and return their results to the session that spawned them.

[![pi-extended-teams demo](assets/pi-extended-teams-demo.gif)](assets/pi-extended-teams-demo.gif)

## Features

- Run readers and writers in parallel. One agent can trace a failure while another checks tests or works on a separate change. File claims help writers coordinate their edits.

- Put several models in each of four tiers, from any subscription or API key. The main agent picks one for each job. It sees what is left of each subscription, how fast it is being used, and which models failed before. That history stays on your computer, and no model is called to make it.

- Run Claude Code, OpenCode, Amp, Codex, or Antigravity (macOS) through optional global profiles. Add a profile to a tier; the CLI controls its own model, effort, and permissions.

- Let a native Pi writer call in specialists. A `mid` or `max` agent that can edit can spawn read helpers when explicitly enabled. Helpers can use Pi or an external harness, report to that writer, and cannot delegate further.

- Direct agent-to-agent messaging lets readers send findings straight to writers. Spawned groups receive a list of their members and tiers, and native Pi agents can wait up to 60 seconds for a clarification reply without polling.

- Follow native Pi agents from the editor. The activity card shows progress, tier, model, elapsed time, and context usage. Down opens the transcript, with theme-aware panels, configurable colors, and expandable tool results. External agents appear in the activity view; inside Herdr, `h` focuses their pane.

- Mouse-wheel and Page Up/Page Down scrolling works inside Herdr, too. Press End to follow live output again.

- Move an agent into its own Herdr pane with `h`. Eligible direct agents resume their saved conversation in a focused sibling pane and keep communicating with the team.

- Correct an agent while it works. Press `m` to message it, `i` to interrupt its current command while keeping its context, or `x` to stop it.

- Keep running agents through same-process `/reload`. Their controls and reports reconnect after the reload; process restarts are not supported.

- Try agents that survive a crash or quit. The experimental `durable_agents` tool runs agents on [Pi Durable](https://earendil.com/posts/pi-durable/); when the session opens again, their unfinished work continues and their reports arrive.

- Choose which of your loaded Pi extensions agents can use. Onboarding recommends models and extension settings for approval.

- Check native Pi agents' work before accepting it. Assign verification commands, record which source they checked, and optionally allow a limited number of repair attempts. Reports distinguish the agent's claimed outcome from check results.

- Keep the findings after agents exit. Reports arrive automatically, can be grouped into a batch summary, and remain recoverable. Save specialist findings for a fresh follow-up; compatible footers can show combined recorded session costs.

## Get started

Try it for one Pi session:

```bash
pi -e npm:pi-extended-teams
```

Or install it:

```bash
pi install npm:pi-extended-teams
```

GitHub installation is also supported: `pi install git:github.com/dantetekanem/pi-extended-teams`.

Run `/pi-extended-teams-onboard` for setup recommendations, then ask for what you need:

> Use separate agents to investigate the failure and check the test coverage. Bring their findings back together.

## Choose models for each tier

Run `/agents-tiers` to add, order, and remove the models of `fast`, `mid`, `high`, and `max`. A tier with no model uses the lead's.

To let the main agent see what is left of your subscriptions, name a command that prints it as JSON in `~/.pi/agent/pi-extended-teams/settings.json`:

```json
{ "quota": { "command": ["hobkin", "usage", "--json"] } }
```

Skip this when you pay by API key. `/agents-tiers status` shows exactly what the main agent is told. [The reference](docs/reference.md#quota) has the JSON format and what is saved.

## External harnesses

External runs need an installed CLI. Inside Herdr each run gets a sibling pane; elsewhere the CLI runs headless, so its profile must let it work without asking for approval. Ask your model to read [the external harness setup guide](docs/external-harnesses.md) to configure profiles in `~/.pi/agent/pi-extended-teams/settings.json`.

Add a profile to a tier with `/agents-tiers`, next to its Pi models. The main agent then picks it by name; `harness` overrides are rejected. Missing external prerequisites fail without falling back to Pi.

External agents write private temporary report artifacts. Pi validates and saves the report before notifying the spawning owner; an idle or finished CLI alone does not count as completion. Pi does not mirror external transcripts, tool activity, tokens, or cost. Assigned checks, automatic repair, checkpoints, and batch-report grouping remain native-only.

## Documentation

[Agent reference](docs/reference.md) covers tiers, keyboard controls, Herdr eligibility, configuration, checks, repair, checkpoints, and extension integration. [External harnesses](docs/external-harnesses.md) covers CLI profiles, tier bindings, permissions, and limits. [The teams skill](skills/teams.md) has orchestration and handoff examples. See [the changelog](CHANGELOG.md) for release history.

Agents run with your system permissions. Read-only roles and file claims are coordination contracts, not sandboxes. See [access disclosures](docs/access.md) and [security reporting](SECURITY.md). [Dependabot alerts setup](docs/dependabot-alerts-setup.md) is a prepared, unexecuted plan for enabling alerts on this repository without automatic remediation PRs.

## Development

```bash
pnpm typecheck
pnpm test:focused
```

## Credits and license

Based on [pi-teams](https://github.com/burggraf/pi-teams), with coordination lineage from [claude-code-teams-mcp](https://github.com/cs50victor/claude-code-teams-mcp).

[MIT](LICENSE).
