# Sprint 1 Retrospective

**Sprint:** 1 (Milestone 1, SRS and UML), ended Wednesday 11 November 2026.
**Result:** SRS, UML use case model, wireframes, database schema and RTM merged to `main` before the deadline (release PRs #25 and #27).

## What went well

- **Everyone shipped their own part on their own branch.** Every member opened at least one pull request into `develop`, and all section PRs were reviewed before merging.
- **Branch protection worked.** No direct pushes to `main` or `develop` after the first README commit; every change went through a PR with an approval from the ScrumMaster or the System Architect.
- **CI became a required check.** Once `build-and-test` was required on `main` and `develop`, a PR with failing tests could no longer merge, which matches our CI/CD NFR (SRS 5.3).
- **Shared names were agreed early.** Actor names, symbols (A, B_min, L_max, r), use case names and error codes were fixed before most sections were written, so the SRS reads as one document.
- **Reviews found real gaps.** For example the missing second-factor requirement (SR-1.3), the Savings floor in the withdrawal trace (UR-5 → SR-2.3), and customer registration missing from the out-of-scope list.

## What didn't go well

- **Fixes after the release.** The schema still had a password column and one error code didn't match the SRS, so a fix PR (#26) and a second release (#27) were needed the next morning.
- **CI arrived after some branches.** Branches made before the CI workflow existed needed an extra push to get a green check.
- **Everyone edited one big file.** All sections lived in `docs/SRS.md`, so people had to be careful about each other's sections, and PRs had to merge in the right order.
- **Few standups.** Only four of six people posted on the standup issue #14, most of them once, instead of regular updates.
- **Commit messages from the web editor.** A few commits made in the GitHub web editor ended up with file names as messages instead of a description.
- **Tight timing.** Most PRs were opened on the last day, which left little room for reviews.

## Actions for Sprint 2

| Action | How |
|---|---|
| No shared file | One file per section in `docs/architecture/`, one owner each |
| Agree names before writing | A fixed list of components, interfaces and names before work starts; changes go through the System Architect |
| Check consistency before release | ScrumMaster checks names and numbers across sections before the release PR, not after |
| Better standups | Post on #28 when starting and when the PR is open |
| Clear commit messages | `docs(arch): ...` format, several small commits per section |
| Diagram sources stay valid | CI renders every `.puml` file |
