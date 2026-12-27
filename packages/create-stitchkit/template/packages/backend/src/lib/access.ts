import { createAuthHook } from 'stitchkit/server';

/**
 * Who may call what, decided before a handler runs and before a body is read.
 *
 * Every operation of a new project is public. One that is not gives its contract another
 * `scope` and gets a rule here; until it has one, it is refused.
 */
export const authorize = createAuthHook<never>({
  resolve: async () => null,
  rules: { public: 'public' },
});
