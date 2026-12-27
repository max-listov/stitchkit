import type {
  VoiceDialogVoice,
  VoiceDialogVoiceHandlers,
  VoiceDialogVoiceOpenOptions,
  VoiceDialogVoiceSession,
} from './dialog-contract';
import { pcm16Samples } from './voice-level';

/**
 * Session pool for a live dialogue voice: keeps one streaming session warm across answers,
 * discards sessions whose interrupted phrases still owe audio so the next answer is never
 * queued behind unheard speech, and drains retiring sessions cleanly on language switches.
 */

/** Per-utterance callbacks owned by one spoken answer. */
export interface VoiceDialogAnswerInternals {
  audio(utterance: number, pcm: Int16Array): void;
  utteranceEnd(utterance: number): void;
  fail(error: Error): void;
}

/** One open or opening synthesis session and its utterance ownership table. */
export interface VoiceDialogLink {
  readonly opening: Promise<VoiceDialogVoiceSession>;
  readonly owners: Map<number, VoiceDialogAnswerInternals>;
  readonly requestedLanguage: string | null | undefined;
  resolvedLanguage: string | null | undefined;
  discarded: boolean;
  retiring: boolean;
}

/** Options when acquiring a voice session from {@link VoiceDialogLinks}. */
export interface VoiceDialogLinkOpenOptions {
  readonly language?: string | null | undefined;
  readonly newTurn?: boolean | undefined;
}

/** Voice session pool managing warmup, language switching, and discard on interruption. */
export interface VoiceDialogLinks {
  currentLanguage(): string | null;
  open(options?: VoiceDialogLinkOpenOptions): Promise<{
    readonly session: VoiceDialogVoiceSession;
    readonly link: VoiceDialogLink;
  }>;
  discard(gone: VoiceDialogLink): void;
  close(): Promise<void>;
}

/** Options for {@link createVoiceDialogLinks}. */
export interface CreateVoiceDialogLinksOptions {
  readonly voice: VoiceDialogVoice;
  readonly initialLanguage?: string | null | undefined;
  readonly normalizeLanguage?: ((language: string) => string | null) | undefined;
  readonly onLanguageSwitch?:
    | ((change: { readonly from: string | null; readonly to: string | null }) => void)
    | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

function defaultNormalizeLanguage(language: string): string {
  return language.trim().toLowerCase();
}

function needsLanguageSwitch(
  effective: string | null | undefined,
  requested: string | null | undefined,
): boolean {
  if (requested === undefined || effective === undefined || effective === null) {
    return false;
  }
  return effective !== requested;
}

/** Create a session pool for a streaming dialogue voice. */
export function createVoiceDialogLinks(
  options: CreateVoiceDialogLinksOptions,
): VoiceDialogLinks {
  let closed = false;
  let link: VoiceDialogLink | null = null;
  const retiringLinks = new Set<VoiceDialogLink>();

  const normalize = (language: string | null | undefined): string | null | undefined => {
    if (language === undefined) return undefined;
    if (language === null) return null;
    const custom = options.normalizeLanguage?.(language);
    return custom ?? defaultNormalizeLanguage(language);
  };

  let activeLanguage: string | null | undefined = normalize(options.initialLanguage);

  function closeSession(target: VoiceDialogLink): void {
    retiringLinks.delete(target);
    target.opening
      .then((session) => session.close())
      .catch(() => {
        // Discarded session close failures are intentionally ignored.
      });
  }

  function retire(gone: VoiceDialogLink): void {
    if (link === gone) link = null;
    if (gone.owners.size === 0) {
      if (gone.discarded) return;
      gone.discarded = true;
      closeSession(gone);
      return;
    }
    gone.retiring = true;
    retiringLinks.add(gone);
  }

  function reopen(requestedLanguage?: string | null): VoiceDialogLink {
    const normalizedRequest = normalize(requestedLanguage);
    const owners = new Map<number, VoiceDialogAnswerInternals>();
    const handlers: VoiceDialogVoiceHandlers = {
      onAudio: (utterance, bytes) =>
        owners.get(utterance)?.audio(utterance, pcm16Samples(bytes)),
      onUtteranceEnd: (utterance) => {
        const owner = owners.get(utterance);
        owners.delete(utterance);
        owner?.utteranceEnd(utterance);
        if (opened.retiring && owners.size === 0 && !opened.discarded) {
          opened.discarded = true;
          closeSession(opened);
        }
      },
      onError: (error) => {
        if (opened.discarded) return;
        options.onError?.(error);
        const failed = new Set(owners.values());
        owners.clear();
        for (const owner of failed) owner.fail(error);
      },
    };
    const openOptions: VoiceDialogVoiceOpenOptions | undefined =
      normalizedRequest !== undefined ? { language: normalizedRequest } : undefined;
    const opened: VoiceDialogLink = {
      opening: options.voice.open(handlers, openOptions),
      owners,
      requestedLanguage: normalizedRequest,
      resolvedLanguage: undefined,
      discarded: false,
      retiring: false,
    };
    link = opened;
    opened.opening.catch((error: unknown) => {
      if (link === opened) link = null;
      options.onError?.(
        error instanceof Error
          ? error
          : new Error('The dialogue voice failed to open', { cause: error }),
      );
    });
    return opened;
  }

  async function open(openOptions?: VoiceDialogLinkOpenOptions): Promise<{
    readonly session: VoiceDialogVoiceSession;
    readonly link: VoiceDialogLink;
  }> {
    const requested = normalize(openOptions?.language);
    let switched = false;
    for (;;) {
      if (closed) throw new Error('The dialogue voice is closed');
      let current = link;
      if (!current) {
        const target = requested !== undefined ? requested : activeLanguage;
        if (
          requested !== undefined &&
          activeLanguage !== undefined &&
          needsLanguageSwitch(activeLanguage, requested)
        ) {
          options.onLanguageSwitch?.({ from: activeLanguage, to: requested });
          activeLanguage = requested;
        } else if (requested !== undefined && activeLanguage === undefined) {
          activeLanguage = requested;
        }
        current = reopen(target);
      }
      const session = await current.opening;
      if (session.closed || current.discarded) {
        if (link === current) link = null;
        continue;
      }
      const effective = normalize(
        session.language !== undefined
          ? session.language
          : current.requestedLanguage !== undefined
            ? current.requestedLanguage
            : activeLanguage,
      );
      current.resolvedLanguage = effective;
      if (activeLanguage === undefined && effective !== undefined) {
        activeLanguage = effective;
      }
      if (
        !switched &&
        requested !== undefined &&
        needsLanguageSwitch(effective, requested) &&
        (current.owners.size === 0 || Boolean(openOptions?.newTurn))
      ) {
        switched = true;
        options.onLanguageSwitch?.({ from: effective ?? null, to: requested });
        activeLanguage = requested;
        retire(current);
        reopen(requested);
        continue;
      }
      return { session, link: current };
    }
  }

  function discard(gone: VoiceDialogLink): void {
    if (gone.discarded) return;
    gone.discarded = true;
    gone.owners.clear();
    if (link === gone) link = null;
    if (!closed && link === null) reopen(activeLanguage);
    closeSession(gone);
  }

  return {
    currentLanguage: () => activeLanguage ?? link?.resolvedLanguage ?? null,
    open,
    discard,
    async close() {
      closed = true;
      const toClose: VoiceDialogLink[] = [...retiringLinks];
      retiringLinks.clear();
      if (link) {
        toClose.push(link);
        link = null;
      }
      await Promise.all(
        toClose.map(async (target) => {
          target.discarded = true;
          target.owners.clear();
          try {
            await (await target.opening).close();
          } catch {
            // Closing an already-failed session is best-effort.
          }
        }),
      );
    },
  };
}
