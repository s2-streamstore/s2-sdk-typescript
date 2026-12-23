# Agent Instructions

- Use `bun`. Don't change dependencies or `bun.lock` unless asked.
- Run `bun run check` and `bun run test` before committing. Both need the `s2-specs` submodule (`git submodule update --init`); E2E tests (`*.e2e.test.ts`) also need `S2_ACCESS_TOKEN`.
- Don't edit `packages/streamstore/src/generated/` by hand. Regenerate with `bun run gen:openapi` or `bun run gen:proto`.
- Add a changeset for user-facing changes: `patch`, or `minor` with a **Breaking:** note for breaking changes.
- Use conventional commit PR titles. The PR title and description become the squash commit.
- Keep tests few and load-bearing:
  - Test behavior that comes from parts working together (e.g. retries across transports, concurrency, I/O), not what one function plainly does.
  - Don't test a lone guard, branch, or one-line rule. A comment explaining why is better.
  - A test must fail when what it guards breaks. Verify against the base branch, and fail fast instead of hanging.
  - Don't sleep to wait for something to happen. Wait for the condition with a deadline (`waitFor` in the tests' `helpers.ts`). Sleep only when elapsed time is what the test is about.
  - Prefer one test of an invariant over several that restate its steps.
  - Real bugs get regression tests that reference the issue.
