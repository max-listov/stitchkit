/**
 * Typed catalog of all 112 official free Telegram forum topic icons returned by
 * `getForumTopicIconStickers`, plus a fail-closed resolver accepting semantic
 * keys, standard emojis (with `U+FE0F` variation-selector normalization), or
 * raw numeric `custom_emoji_id` values.
 *
 * Verified against Telegram Bot API `getForumTopicIconStickers` on 2026-12-27.
 */

import { z } from 'zod';
import { abortReason } from '../internal/abort-race';
import { callTelegramBotApi } from './bot-api';
import {
  type TelegramOutboundBudget,
  type TelegramOutboundLane,
  telegramOutboundBudget,
} from './outbound-budget';
import type { TelegramFetch } from './transport';

/**
 * Official catalog of all 112 free Telegram forum topic icons (`getForumTopicIconStickers`).
 * Bots without Telegram Premium may use any of these `customEmojiId` values in
 * `createForumTopic` and `editForumTopic`.
 */
export const TELEGRAM_FORUM_TOPIC_ICONS = {
  newspaper: { emoji: '📰', customEmojiId: '5434144690511290129' },
  lightbulb: { emoji: '💡', customEmojiId: '5312536423851630001' },
  bolt: { emoji: '⚡️', customEmojiId: '5312016608254762256' },
  'studio-mic': { emoji: '🎙', customEmojiId: '5377544228505134960' },
  top: { emoji: '🔝', customEmojiId: '5418085807791545980' },
  'speaking-head': { emoji: '🗣', customEmojiId: '5370870893004203704' },
  cool: { emoji: '🆒', customEmojiId: '5420216386448270341' },
  alert: { emoji: '❗️', customEmojiId: '5379748062124056162' },
  note: { emoji: '📝', customEmojiId: '5373251851074415873' },
  calendar: { emoji: '📆', customEmojiId: '5433614043006903194' },
  folder: { emoji: '📁', customEmojiId: '5357315181649076022' },
  search: { emoji: '🔎', customEmojiId: '5309965701241379366' },
  megaphone: { emoji: '📣', customEmojiId: '5309984423003823246' },
  fire: { emoji: '🔥', customEmojiId: '5312241539987020022' },
  heart: { emoji: '❤️', customEmojiId: '5312138559556164615' },
  question: { emoji: '❓', customEmojiId: '5377316857231450742' },
  'chart-up': { emoji: '📈', customEmojiId: '5350305691942788490' },
  'chart-down': { emoji: '📉', customEmojiId: '5350713563512052787' },
  gem: { emoji: '💎', customEmojiId: '5309958691854754293' },
  'money-bag': { emoji: '💰', customEmojiId: '5350452584119279096' },
  'money-wings': { emoji: '💸', customEmojiId: '5309929258443874898' },
  coin: { emoji: '🪙', customEmojiId: '5377690785674175481' },
  'currency-exchange': { emoji: '💱', customEmojiId: '5310107765874632305' },
  interrobang: { emoji: '⁉️', customEmojiId: '5377438129928020693' },
  gamepad: { emoji: '🎮', customEmojiId: '5309950797704865693' },
  laptop: { emoji: '💻', customEmojiId: '5350554349074391003' },
  phone: { emoji: '📱', customEmojiId: '5409357944619802453' },
  car: { emoji: '🚗', customEmojiId: '5312322066328853156' },
  home: { emoji: '🏠', customEmojiId: '5312486108309757006' },
  'heart-arrow': { emoji: '💘', customEmojiId: '5310029292527164639' },
  party: { emoji: '🎉', customEmojiId: '5310228579009699834' },
  'double-alert': { emoji: '‼️', customEmojiId: '5377498341074542641' },
  trophy: { emoji: '🏆', customEmojiId: '5312315739842026755' },
  'checkered-flag': { emoji: '🏁', customEmojiId: '5408906741125490282' },
  clapper: { emoji: '🎬', customEmojiId: '5368653135101310687' },
  'music-note': { emoji: '🎵', customEmojiId: '5310045076531978942' },
  'no-under-18': { emoji: '🔞', customEmojiId: '5420331611830886484' },
  books: { emoji: '📚', customEmojiId: '5350481781306958339' },
  crown: { emoji: '👑', customEmojiId: '5357107601584693888' },
  soccer: { emoji: '⚽️', customEmojiId: '5375159220280762629' },
  basketball: { emoji: '🏀', customEmojiId: '5384327463629233871' },
  tv: { emoji: '📺', customEmojiId: '5350513667144163474' },
  eyes: { emoji: '👀', customEmojiId: '5357121491508928442' },
  'biting-lip': { emoji: '🫦', customEmojiId: '5357185426392096577' },
  strawberry: { emoji: '🍓', customEmojiId: '5310157398516703416' },
  lipstick: { emoji: '💄', customEmojiId: '5310262535021142850' },
  'high-heel': { emoji: '👠', customEmojiId: '5368741306484925109' },
  airplane: { emoji: '✈️', customEmojiId: '5348436127038579546' },
  luggage: { emoji: '🧳', customEmojiId: '5357120306097956843' },
  beach: { emoji: '🏖', customEmojiId: '5310303848311562896' },
  'partly-cloudy': { emoji: '⛅️', customEmojiId: '5350424168615649565' },
  unicorn: { emoji: '🦄', customEmojiId: '5413625003218313783' },
  'shopping-bags': { emoji: '🛍', customEmojiId: '5350699789551935589' },
  handbag: { emoji: '👜', customEmojiId: '5377478880577724584' },
  'shopping-cart': { emoji: '🛒', customEmojiId: '5431492767249342908' },
  locomotive: { emoji: '🚂', customEmojiId: '5350497316203668441' },
  'motor-boat': { emoji: '🛥', customEmojiId: '5350422527938141909' },
  'snow-mountain': { emoji: '🏔', customEmojiId: '5418196338774907917' },
  camping: { emoji: '🏕', customEmojiId: '5350648297189023928' },
  robot: { emoji: '🤖', customEmojiId: '5309832892262654231' },
  'mirror-ball': { emoji: '🪩', customEmojiId: '5350751634102166060' },
  ticket: { emoji: '🎟', customEmojiId: '5377624166436445368' },
  'pirate-flag': { emoji: '🏴‍☠️', customEmojiId: '5386395194029515402' },
  'ballot-box': { emoji: '🗳', customEmojiId: '5350387571199319521' },
  'graduation-cap': { emoji: '🎓', customEmojiId: '5357419403325481346' },
  telescope: { emoji: '🔭', customEmojiId: '5368585403467048206' },
  microscope: { emoji: '🔬', customEmojiId: '5377580546748588396' },
  'music-notes': { emoji: '🎶', customEmojiId: '5377317729109811382' },
  mic: { emoji: '🎤', customEmojiId: '5382003830487523366' },
  'man-dancing': { emoji: '🕺', customEmojiId: '5357298525765902091' },
  'woman-dancing': { emoji: '💃', customEmojiId: '5357370526597653193' },
  'military-helmet': { emoji: '🪖', customEmojiId: '5357188789351490453' },
  briefcase: { emoji: '💼', customEmojiId: '5348227245599105972' },
  'test-tube': { emoji: '🧪', customEmojiId: '5411138633765757782' },
  family: { emoji: '👨‍👩‍👧‍👦', customEmojiId: '5386435923204382258' },
  baby: { emoji: '👶', customEmojiId: '5377675010259297233' },
  pregnant: { emoji: '🤰', customEmojiId: '5386609083400856174' },
  'nail-polish': { emoji: '💅', customEmojiId: '5368808634392257474' },
  'classical-building': { emoji: '🏛', customEmojiId: '5350548830041415279' },
  abacus: { emoji: '🧮', customEmojiId: '5355127101970194557' },
  printer: { emoji: '🖨', customEmojiId: '5386379624773066504' },
  'police-officer': { emoji: '👮‍♂️', customEmojiId: '5377494501373780436' },
  stethoscope: { emoji: '🩺', customEmojiId: '5350307998340226571' },
  pill: { emoji: '💊', customEmojiId: '5310094636159607472' },
  syringe: { emoji: '💉', customEmojiId: '5310139157790596888' },
  soap: { emoji: '🧼', customEmojiId: '5377468357907849200' },
  'id-card': { emoji: '🪪', customEmojiId: '5418115271267197333' },
  customs: { emoji: '🛃', customEmojiId: '5372819184658949787' },
  'fork-knife-plate': { emoji: '🍽', customEmojiId: '5350344462612570293' },
  fish: { emoji: '🐟', customEmojiId: '5384574037701696503' },
  palette: { emoji: '🎨', customEmojiId: '5310039132297242441' },
  'performing-arts': { emoji: '🎭', customEmojiId: '5350658016700013471' },
  'top-hat': { emoji: '🎩', customEmojiId: '5357504778685392027' },
  'crystal-ball': { emoji: '🔮', customEmojiId: '5350367161514732241' },
  'tropical-drink': { emoji: '🍹', customEmojiId: '5350520238444126134' },
  'birthday-cake': { emoji: '🎂', customEmojiId: '5310132165583840589' },
  coffee: { emoji: '☕️', customEmojiId: '5350392020785437399' },
  sushi: { emoji: '🍣', customEmojiId: '5350406176997646350' },
  burger: { emoji: '🍔', customEmojiId: '5350403544182694064' },
  pizza: { emoji: '🍕', customEmojiId: '5350444672789519765' },
  microbe: { emoji: '🦠', customEmojiId: '5312424913615723286' },
  speech: { emoji: '💬', customEmojiId: '5417915203100613993' },
  'christmas-tree': { emoji: '🎄', customEmojiId: '5312054580060625569' },
  pumpkin: { emoji: '🎃', customEmojiId: '5309744892677727325' },
  'writing-hand': { emoji: '✍️', customEmojiId: '5238156910363950406' },
  star: { emoji: '⭐️', customEmojiId: '5235579393115438657' },
  check: { emoji: '✅', customEmojiId: '5237699328843200968' },
  medal: { emoji: '🎖', customEmojiId: '5238027455754680851' },
  clown: { emoji: '🤡', customEmojiId: '5238234236955148254' },
  brain: { emoji: '🧠', customEmojiId: '5237889595894414384' },
  'guide-dog': { emoji: '🦮', customEmojiId: '5237999392438371490' },
  cat: { emoji: '🐈', customEmojiId: '5235912661102773458' },
} as const;

/** Semantic key naming one of the 112 official free Telegram forum topic icons. */
export type TelegramForumTopicIconKey = keyof typeof TELEGRAM_FORUM_TOPIC_ICONS;

/** One catalog entry in {@link TELEGRAM_FORUM_TOPIC_ICONS}. */
export interface TelegramForumTopicIconEntry {
  readonly key: TelegramForumTopicIconKey;
  readonly emoji: string;
  readonly customEmojiId: string;
}

/** Ordered list of all 112 semantic keys in {@link TELEGRAM_FORUM_TOPIC_ICONS}. */
export const TELEGRAM_FORUM_TOPIC_ICON_KEYS = [
  'newspaper',
  'lightbulb',
  'bolt',
  'studio-mic',
  'top',
  'speaking-head',
  'cool',
  'alert',
  'note',
  'calendar',
  'folder',
  'search',
  'megaphone',
  'fire',
  'heart',
  'question',
  'chart-up',
  'chart-down',
  'gem',
  'money-bag',
  'money-wings',
  'coin',
  'currency-exchange',
  'interrobang',
  'gamepad',
  'laptop',
  'phone',
  'car',
  'home',
  'heart-arrow',
  'party',
  'double-alert',
  'trophy',
  'checkered-flag',
  'clapper',
  'music-note',
  'no-under-18',
  'books',
  'crown',
  'soccer',
  'basketball',
  'tv',
  'eyes',
  'biting-lip',
  'strawberry',
  'lipstick',
  'high-heel',
  'airplane',
  'luggage',
  'beach',
  'partly-cloudy',
  'unicorn',
  'shopping-bags',
  'handbag',
  'shopping-cart',
  'locomotive',
  'motor-boat',
  'snow-mountain',
  'camping',
  'robot',
  'mirror-ball',
  'ticket',
  'pirate-flag',
  'ballot-box',
  'graduation-cap',
  'telescope',
  'microscope',
  'music-notes',
  'mic',
  'man-dancing',
  'woman-dancing',
  'military-helmet',
  'briefcase',
  'test-tube',
  'family',
  'baby',
  'pregnant',
  'nail-polish',
  'classical-building',
  'abacus',
  'printer',
  'police-officer',
  'stethoscope',
  'pill',
  'syringe',
  'soap',
  'id-card',
  'customs',
  'fork-knife-plate',
  'fish',
  'palette',
  'performing-arts',
  'top-hat',
  'crystal-ball',
  'tropical-drink',
  'birthday-cake',
  'coffee',
  'sushi',
  'burger',
  'pizza',
  'microbe',
  'speech',
  'christmas-tree',
  'pumpkin',
  'writing-hand',
  'star',
  'check',
  'medal',
  'clown',
  'brain',
  'guide-dog',
  'cat',
] as const satisfies readonly TelegramForumTopicIconKey[];

/** Zod schema validating any of the 112 semantic keys in {@link TELEGRAM_FORUM_TOPIC_ICONS}. */
export const TelegramForumTopicIconKeySchema = z.enum(TELEGRAM_FORUM_TOPIC_ICON_KEYS);

/**
 * Input accepted by {@link resolveTelegramForumTopicIconId} and `icon` fields on forum topic
 * calls: a typed semantic key (`'folder'`, `'megaphone'`, `'fire'`, ...), a standard emoji from
 * the catalog (`'📁'`, `'📣'`, `'🔥'`, with or without `U+FE0F`), or a raw numeric
 * `custom_emoji_id` string.
 */
export type TelegramForumTopicIconInput = TelegramForumTopicIconKey | (string & {});

/** Parsed sticker record returned by Telegram's `getForumTopicIconStickers`. */
export const TelegramForumTopicIconStickerSchema = z.strictObject({
  emoji: z.string().min(1).optional(),
  customEmojiId: z.string().min(1),
  fileId: z.string().min(1),
  width: z.int().positive(),
  height: z.int().positive(),
});
/** Forum topic icon sticker inferred from {@link TelegramForumTopicIconStickerSchema}. */
export type TelegramForumTopicIconSticker = z.infer<
  typeof TelegramForumTopicIconStickerSchema
>;

function normalizeEmoji(value: string): string {
  return value.replace(/\uFE0F/gu, '');
}

const KEY_TO_CUSTOM_EMOJI_ID = new Map<string, string>();
const EMOJI_TO_CUSTOM_EMOJI_ID = new Map<string, string>();

for (const key of TELEGRAM_FORUM_TOPIC_ICON_KEYS) {
  const entry = TELEGRAM_FORUM_TOPIC_ICONS[key];
  KEY_TO_CUSTOM_EMOJI_ID.set(key, entry.customEmojiId);
  EMOJI_TO_CUSTOM_EMOJI_ID.set(normalizeEmoji(entry.emoji), entry.customEmojiId);
}

/**
 * Resolve a forum topic icon to its Telegram `custom_emoji_id` string.
 *
 * Accepts:
 * - any semantic key from {@link TELEGRAM_FORUM_TOPIC_ICONS} (`'folder'`, `'fire'`, ...),
 * - any matching emoji from the official catalog (normalizing `U+FE0F` variation selectors),
 * - a raw numeric `custom_emoji_id` string (`^\d+$`).
 *
 * Fails closed with `TypeError` (non-string or blank) or `RangeError` (unrecognized input).
 */
export function resolveTelegramForumTopicIconId(
  icon: TelegramForumTopicIconInput,
): string {
  if (typeof icon !== 'string') {
    throw new TypeError('Forum topic icon must be a non-empty string');
  }
  const trimmed = icon.trim();
  if (trimmed.length === 0) {
    throw new TypeError('Forum topic icon must be a non-empty string');
  }
  const byKey = KEY_TO_CUSTOM_EMOJI_ID.get(trimmed);
  if (byKey !== undefined) return byKey;
  const byEmoji = EMOJI_TO_CUSTOM_EMOJI_ID.get(normalizeEmoji(trimmed));
  if (byEmoji !== undefined) return byEmoji;
  if (/^\d+$/u.test(trimmed)) return trimmed;
  throw new RangeError(
    `Unknown Telegram forum topic icon "${trimmed}": expected a key from TELEGRAM_FORUM_TOPIC_ICONS, a catalog emoji, or a numeric custom_emoji_id`,
  );
}

const WireForumTopicIconStickerSchema = z
  .object({
    emoji: z.string().min(1).optional(),
    custom_emoji_id: z.string().min(1),
    file_id: z.string().min(1),
    width: z.int().positive(),
    height: z.int().positive(),
  })
  .loose();

const WireForumTopicIconStickersSchema = z.array(WireForumTopicIconStickerSchema);

/** Input for {@link getTelegramForumTopicIconStickers}. */
export interface GetTelegramForumTopicIconStickersInput {
  readonly token: string;
  readonly apiRoot?: string;
  readonly fetch?: TelegramFetch;
  readonly signal?: AbortSignal;
  /** Outbound budget to run `getForumTopicIconStickers` through. Default: the token's shared `telegramOutboundBudget`. */
  readonly budget?: TelegramOutboundBudget;
  /** Outbound budget lane. Default `'interactive'`. */
  readonly lane?: TelegramOutboundLane;
  /** Maximum time to wait in the outbound budget queue before failing closed. */
  readonly maxWaitMs?: number;
}

/** Fetch the live list of official free Telegram forum topic icon stickers (`getForumTopicIconStickers`). */
export async function getTelegramForumTopicIconStickers(
  input: GetTelegramForumTopicIconStickersInput,
): Promise<readonly TelegramForumTopicIconSticker[]> {
  if (input.signal?.aborted) throw abortReason(input.signal);
  const budget = input.budget ?? telegramOutboundBudget({ token: input.token });
  const raw = await budget.run(
    'getForumTopicIconStickers',
    {},
    input.signal,
    () =>
      callTelegramBotApi({
        token: input.token,
        method: 'getForumTopicIconStickers',
        ...(input.signal !== undefined && { signal: input.signal }),
        ...(input.apiRoot !== undefined && { apiRoot: input.apiRoot }),
        ...(input.fetch !== undefined && { fetch: input.fetch }),
      }),
    {
      ...(input.lane !== undefined && { lane: input.lane }),
      ...(input.maxWaitMs !== undefined && { maxWaitMs: input.maxWaitMs }),
    },
  );
  const parsed = WireForumTopicIconStickersSchema.parse(raw);
  return parsed.map((sticker) =>
    TelegramForumTopicIconStickerSchema.parse({
      ...(sticker.emoji !== undefined && { emoji: sticker.emoji }),
      customEmojiId: sticker.custom_emoji_id,
      fileId: sticker.file_id,
      width: sticker.width,
      height: sticker.height,
    }),
  );
}
