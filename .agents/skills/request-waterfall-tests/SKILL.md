---
name: request-waterfall-tests
description: Add or change tests for the files that a page requests or preloads. Use when a change affects requests, round trips, preloads, chunks, CSS loading, share loading or remote entries, when you add a plugin option that affects them, or when a request waterfall snapshot fails.
---

# Tests for the requests of a page

These rules apply when a change affects the files that a page requests or preloads.

1. Use the matrix by default. It is in `integration/helpers/requestCombinations.ts`. The rows are in
   `integration/request-combinations-browser.test.ts` (builds) and
   `integration/request-combinations-dev-browser.test.ts` (dev).
2. Before you add a test, find the rows that already have your options. If they cover your change, do
   not add a test.
3. To cover a new option or value, add it to `dimensions` and use it in `createPage()`. The test "the
   rows contain every pair of values" then lists the missing combinations. Change or add rows until the
   list is empty. Prefer a change to a row: each row adds a page load.
4. Add a test to `integration/requests-browser.test.ts` only if you have a reason. The header of that
   file gives the two permitted reasons, `Setup` and `Reference`. Write the reason in a comment above
   the test.
5. If a snapshot changes, find the cause before you update it. More requests or more round trips make
   the page slower.

Run `pnpm build` once before you run the integration tests.
