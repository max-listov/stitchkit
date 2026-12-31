/** What the runtimes of agents call the conversation in the environment of the commands they start. */
const NAMES = { claude: 'CLAUDE_CODE_SESSION_ID', codex: 'CODEX_THREAD_ID' } as const;

/** What the host knows of the session in which a command runs. */
export interface ProgramSession {
  /** The runtime of its agent, such as `claude` or `codex`. */
  readonly provider: string;
  /** The conversation it is in now. */
  readonly conversation?: string | null | undefined;
  /** Every conversation it has been in. */
  readonly conversations?: readonly { readonly id: string }[] | undefined;
}

/**
 * The conversation of the agent that started this command, by the identifier the host knows it by. A
 * command reads it from its own environment and sends it to its service.
 *
 * The environment is not always enough. An MCP server that outlives a conversation still has the name of
 * the old one, and a runtime started by another one hands on both names. Give the `session`, as the host
 * tells it, where you can ask for it: an earlier conversation of the session is then the present one,
 * and of two names that of its runtime counts.
 *
 * `undefined` when no agent started it, and when two are named and nothing says which one this is. An
 * action under a wrong conversation would be worse than one under none.
 */
export function resolveConversationId(
  env: Readonly<Record<string, string | undefined>>,
  session?: ProgramSession,
): string | undefined {
  const present = session?.conversation ?? undefined;
  const named = Object.entries(NAMES).flatMap(([provider, name]) => {
    const conversation = env[name]?.trim();
    return conversation ? [{ provider, conversation }] : [];
  });
  const [only, ...others] = named;
  const own = named.find(({ provider }) => provider === session?.provider);
  const found = own ?? (others.length === 0 ? only : undefined);
  if (!found) return named.length === 0 ? present : undefined;
  const isEarlier = session?.conversations?.some(({ id }) => id === found.conversation);
  return isEarlier ? (present ?? found.conversation) : found.conversation;
}
