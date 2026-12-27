/** The variables your features add. They join the common ones in `variables.ts`. */
export const featureServerSchema = {
  // PRICE_LIST_URL: z.url(),
};

/**
 * Which of them name a file a role writes, and what to call that file elsewhere.
 * An acceptance run gives each one a file of its own, so it never writes yours.
 */
export const featureFiles: Record<string, string> = {};
