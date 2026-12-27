/**
 * How long a role needs to stop, from one set of numbers.
 *
 * The role enforces the parts, and whatever supervises it allows their sum:
 * `scripts/roles.ts` does, and a host that kills sooner ends a role in the middle
 * of its shutdown. A 15 s drain and 5 s of forcing already spend a 20 s timeout
 * before cleanup begins. Each part is bounded, because an unbounded close would
 * turn the sum into an estimate.
 */

/** After the drain deadline, how long a forced finish may take. */
export const FORCE_BUDGET_MS = 5_000;

/** After the server is done, how long the role's own closes may take. */
export const CLEANUP_BUDGET_MS = 5_000;

/** The shortest time a supervisor may allow a role and still see it finish. */
export function terminationBudgetMs(role: { drainFloorMs: number }): number {
  return role.drainFloorMs + FORCE_BUDGET_MS + CLEANUP_BUDGET_MS;
}
