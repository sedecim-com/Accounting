# Verify a single merge queue entry

A green check on a pull request (PR) does not prove that the queued commit passed its checks or received an independent review.

1. Open the PR. Note the target branch, the latest PR commit and the reviews that apply to it.
2. Confirm that the queue contains only the intended PR. Record the base commit and the temporary group commit. Stop if either is missing.
3. In Actions, open the `merge_group` run for the group commit, not the PR commit. Check the run attempt and confirm that every required job succeeded.
4. Verify that the independent review covers that same group commit. If the base, PR commit, group commit, run attempt or group membership changes, discard the previous evidence and start again.
5. Even after a success message, manually compare the PR history with the target branch to confirm the outcome. If they disagree or the result is unclear, stop, keep the run identifiers and ask the maintainer to reconcile the records. Do not automatically retry.

This checklist does not enable the queue or authorize a merge.
