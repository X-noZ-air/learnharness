# Werft upstream updates

`werft` is the fork's production branch. `main` mirrors upstream.
Feature branches target `werft` through a pull request and the normal CI matrix.
The upstream notification jobs are restricted to the original repository.

## Trigger contract

The workflow's GitHub cron is the regular trigger: **Werft upstream updates**
runs once per night at 02:17 UTC on `werft`. The update job runs only on
`X-noZ-air/learnharness`. On that fork, open **Actions**, select **Werft upstream
updates**, and click **Enable workflow** if GitHub offers it. GitHub starts
scheduled runs late under load and stops them while Actions is paused or
disabled on the fork, so check the nightly run by its result and the journal's
`last_successful_poll_at`.

A poll can also be started by hand with an authenticated `workflow_dispatch`
request on `werft`. Use an identity with Actions write access to the fork and
omit the replay inputs.

```text
POST /repos/X-noZ-air/learnharness/actions/workflows/werft-updates.yml/dispatches
{"ref":"werft","return_run_details":true}
```

The response identifies the Actions run.

## Update and branch protection

The poller starts at upstream v0.7.0, lists published stable releases, pins
their GitHub release IDs and peeled commit SHAs, and processes them in version
order. Each poll looks for the entire backlog.

Each release gets one integration branch and one pull request. The branch is
built as a two-parent merge of the current base and the upstream tag. The poller
dispatches **CI** on its own trusted ref with the exact candidate SHA, base SHA,
and pull request. The quality and Linux x64 standalone jobs use that candidate
with read-only permissions, no persisted checkout credentials, and npm caching
disabled. CI retries the full plan-label browser smoke up to twice. Three
failed attempts leave the Linux job red. The trusted poller posts `werft/ci`
only after it verifies the dispatched run and both required jobs.
The separate **Werft feature CI status** reporter sets that context for ordinary
pull requests, including changes to workflows and scripts, when CI succeeds.
Firstmate reviews delivery automation before merging those pull requests. The
upstream poller refuses upstream releases that change protected automation files.

The fork's default workflow permissions are read-only. GitHub combines the
switch for allowing Actions to create and approve pull requests. This repo uses
it for bot-created pull requests. The update workflows submit no approval
reviews and need only the built-in `GITHUB_TOKEN`.

The **Werft required CI and merge commits** ruleset applies to `werft`, with
merge commits, no force-push or bypass, and strict `werft/ci` from GitHub Actions
(app ID 15368). It requires zero GitHub approval reviews. On initial setup,
merge the delivery change and enable the CI reporter if it was paused during
setup. Verify that the reporter produces the context, then activate the staged
ruleset and query the effective branch rules before the first production replay. Both the ruleset and
workflow permissions can be managed through GitHub's API.

The poller rechecks the base and head before requesting a merge with the
expected head SHA. It verifies the merge parents before handing off to the
[release workflow](werft-release.md#release-triggers). The journal records the
release run URL or `release workflow not present` if the merged commit has no
such workflow. A later poll can retry the handoff if GitHub disconnects before
returning a run ID.

### Reviewed adoption of v0.8.0 through v0.9.3

This stable interval is integrated by one ordinary pull request, not by an
update candidate. The original v0.8.0 protected changes were reviewed separately:

| File | Reviewed effect |
| --- | --- |
| `.github/workflows/discord-progress.yml` | Posts to the configured native Discord webhook only in the public upstream repository. The privileged trigger grants no GitHub token permissions and never checks out or executes the pull request. The fork does not send notifications. |
| `.github/workflows/notify-website-announcement.yml` | Removes the former upstream-only announcement dispatch and its token use. The fork's own release workflow is separate. |
| `scripts/build-server.mjs` | Rejects broken, nested and escaping external-module links before shipping an installer. The integrated version also checks the traced runtime closure and still packages the isolated browser helper and shutdown launcher. |
| `scripts/smoke-plan-labels.mjs` | Forces off-screen plan rows to lay out for every font so the browser assertions read current geometry. |
| `scripts/smoke-plugin-browser.mjs` | Tests the restricted Community plugins default and opts in only in a local test profile; also retains the fork's versioned source-link check. |
| `scripts/smoke-plugin-runtime.mjs` | Enables the disposable test plugin only after checking restricted discovery and switches Community plugins off again. |
| `scripts/sync-community-catalog.ts` | Validates the catalog in an explicitly selected website checkout and writes generated contract files there, never the source catalog. This CLI is not called by release or candidate CI. |

Later tags add a Python skills test to the standard CI workflow, native
packaging resources and asset checks, and browser/runtime smoke scripts for
selection, composer, transcript, panels, images and desktop preferences. The
normal fork CI matrix, candidate isolation, required status context and
release provenance checks remain in place.

After the pull request merges, a regular poll verifies that all five stable
release IDs and peeled SHAs from v0.8.0 through v0.9.3 are pinned in order,
that the protected branch contains the exact reviewed fork merge (not just
the target upstream commit), and that no candidate
would be displaced. It records the already adopted interval and advances the
journal to v0.9.3. It does not open a candidate or dispatch another release
build for that interval. The ordinary push-to-`werft` trigger publishes the
merged version. A missing, changed or unexpected tag does not qualify; later
tags still go through the unmodified classification and CI path.

To turn off the update automation, disable **Werft upstream updates** on its
Actions page, or send `PUT /repos/X-noZ-air/learnharness/actions/workflows/werft-updates.yml/disable`.
Cancel an in-flight update run too when an immediate stop is required. The same
page, or the workflow's `enable` API endpoint, re-enables future polls.

## State and refusals

Read `state.json` from the `werft-updates/state/werft` branch. It records the
observed releases, the last accepted tag and merge, `last_successful_poll_at`,
the active candidate, the latest outcome, and `last_refusal`. The latter retains
the most recent refusal after a retry. Each refusal has a reason, upstream tag,
candidate commit (null before a candidate exists), step, timestamp, and run URL.
The Git history of the state branch retains prior outcomes.

| Reason | Meaning |
| --- | --- |
| `moved_tag`, `vanished_tag`, `vanished_release` | The recorded upstream identity changed or disappeared. |
| `non_descendant` | The release or the target branch lost required ancestry. |
| `merge_conflict` | Git could not build a clean candidate. |
| `automation_changed` | Upstream changed protected automation files. The record names the files and every run prints the review and adoption steps. |
| `unknown_runtime_target` | The release introduced an unrecognized Node or platform requirement. |
| `red_checks`, `unexpected_check_run` | Required tests failed or the run could not be attributed to the exact candidate. |
| `earlier_release_found` | A lower stable tag appeared during CI. It is processed before the postponed candidate. |
| `base_moved` | The tested base advanced. The next poll can rebuild and retest the same pull request. |
| `missing_protection`, `operation_failed` | The branch rules or a Git/GitHub operation could not be verified. |

Use **Run workflow** on `werft` to run the poll immediately. An unchanged red
candidate stays stopped unless you select `retry_failed`, which dispatches new
checks on the same candidate and pull request. Repair conflicts or review
automation/runtime changes through a feature pull request that updates the
poller's protected-file or runtime policy for the exact reviewed release. Keep
the state branch as the source of the pinned upstream identities.

To verify a protected automation refusal, dispatch **Werft upstream updates**
on the branch under test with only `verify_automation_refusal` set to the
published tag, for example `v0.8.0`. The read-only job compares the tag with
the production seed `v0.7.0` and passes when the automation policy refuses it.
This job only fetches upstream release data and Git objects. It never writes
the journal or publishes a candidate.

## Isolated replay

Create an expendable `werft-replay-*` base from a published stable tag and
apply an equivalent strict test ruleset to it. Select `werft` as the workflow
ref and supply `replay_base`, `replay_start`, and `replay_end`. The end tag
must be at or before v0.7.0. The historical v0.7.0 replay expects the reviewed
v0.7.0 versions of the two upstream workflow files and the plan-label smoke
script already on the test base.
Replay uses a separate state branch, posts checks in the fork, and skips release
dispatch. Re-run the same inputs to verify that no extra pull request is opened.
After recording results, close any outstanding test pull requests and remove
the temporary ruleset, test branches, and test state refs.

## Host setup for demos

See the [demo helper host checks](werft-demo-helper.md) before switching releases.
