import { z } from 'zod';
import type { ErrorDefinition, ErrorFactory } from '../../../contract/errors-factory';
import { defineEndpoints } from '../../../contract/fragments';
import { type MacosWindowErrorCode, macosWindowErrors } from './window-errors';

/**
 * Where a window stands. `front`: nothing stands before it. `behind`: another window does, at least
 * partly. `minimized`: it is in the Dock. `elsewhere`: on another desktop. `closed`: there is none.
 */
export const MACOS_WINDOW_STANDS = [
  'front',
  'behind',
  'minimized',
  'elsewhere',
  'closed',
] as const;
/** Where a window stands: one of {@link MACOS_WINDOW_STANDS}. */
export type MacosWindowStands = (typeof MACOS_WINDOW_STANDS)[number];

/** Options for {@link defineMacosWindow}. */
export interface MacosWindowOptions<
  TScreens extends Record<string, string | null>,
  TPlace extends z.ZodRawShape,
  TItem extends z.ZodRawShape,
> {
  /**
   * Every screen that has a name. The text says what can be opened there by its name, for example
   * `'a device or a board'`, and `null` that there is nothing.
   */
  readonly screens: TScreens;
  /** What a place has besides its `screen`: the IDs of what is open there. */
  readonly place: TPlace;
  /** What the answer says of an open thing besides its `id` and `name`; `{}` when that is all. */
  readonly item: TItem;
}

const { errors } = macosWindowErrors;
/** An ask and its answer are a few IDs. */
const MAX_ASK_BYTES = 16 * 1024;

/**
 * The contract of a command that shows a person a place in the window of the app: `show` for whoever
 * asks, `asks` and `tell` for the app. The product declares its screens, and puts the endpoints under
 * its own prefix and scope:
 *
 *     export const appWindow = defineMacosWindow({
 *       screens: { home: null, devices: 'a device or a board' },
 *       place: { device: z.string().nullable() },
 *       item: {},
 *     });
 *     export const windowContract = defineContract(
 *       { prefix: 'window', scope: 'owner' },
 *       appWindow.endpoints,
 *     );
 */
export function defineMacosWindow<
  const TScreens extends Record<string, string | null>,
  TPlace extends z.ZodRawShape,
  TItem extends z.ZodRawShape,
>({ screens, place: placeShape, item }: MacosWindowOptions<TScreens, TPlace, TItem>) {
  for (const taken of ['id', 'name'])
    if (taken in item) throw new Error(`defineMacosWindow: an item has its own ${taken}`);
  if ('screen' in placeShape)
    throw new Error('defineMacosWindow: a place has its own screen');
  type Screen = keyof TScreens & string;
  const isScreen = (name: string): name is Screen => Object.hasOwn(screens, name);
  const names = Object.keys(screens).filter(isScreen);
  const screen = z.enum(names);
  const place = z.object({ screen, ...placeShape });
  const stands = z.enum(MACOS_WINDOW_STANDS);
  const opens = names.flatMap((name) => {
    const what = screens[name];
    return what === null || what === undefined ? [] : [`${name}: ${what}`];
  });
  const endpoints = defineEndpoints({
    show: {
      method: 'POST',
      // A command in every product, whatever its contracts expose by default.
      expose: ['HTTP', 'CLI'],
      path: '/show',
      tool: { name: 'show' },
      desc: 'Open a place in the window of the app, or say where the window stands. The answer is what the window shows then. It stays behind the other windows and the keyboard stays where it is.',
      input: z
        .strictObject({
          screen: screen
            .optional()
            .describe('Without it nothing changes, and the answer says what is open'),
          item: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe(
              opens.length === 0
                ? 'No screen opens anything by its name'
                : `What to open there, by its name or ID. ${opens.join('; ')}`,
            ),
          front: z
            .boolean()
            .default(false)
            .describe('Bring the window before the others. The keyboard stays'),
        })
        .superRefine((asked, ctx) => {
          if (asked.item === undefined) return;
          if (asked.screen === undefined)
            ctx.addIssue({
              code: 'custom',
              path: ['screen'],
              message: `Name the screen of this item: ${names.join(', ')}`,
            });
          else if (screens[asked.screen] === null)
            ctx.addIssue({
              code: 'custom',
              path: ['item'],
              message: `The screen ${asked.screen} opens nothing by its name`,
            });
        }),
      output: z.object({
        stands,
        /** `null`: nothing is open. */
        screen: screen.nullable(),
        item: z.object({ id: z.string(), name: z.string(), ...item }).nullable(),
      }),
      refuses: [
        errors.APP_NOT_OPEN,
        errors.APP_SILENT,
        errors.WINDOW_BUSY,
        errors.WINDOW_ELSEWHERE,
        errors.ITEM_NEEDED,
        errors.ITEM_NOT_FOUND,
        errors.ITEM_NOT_CLEAR,
      ] satisfies readonly ErrorFactory<
        MacosWindowErrorCode,
        { status: ErrorDefinition['status']; retryable: false }
      >[],
      // Longer than the app may take to open a place.
      timeout: 30_000,
    },
    asks: {
      method: 'POST',
      expose: ['HTTP'],
      path: '/asks',
      desc: 'The app hears here which place somebody wants to see.',
      stream: {
        item: z.object({
          request: z.uuid(),
          place: place.nullable(),
          front: z.boolean(),
        }),
        format: 'ndjson',
        maxFrameBytes: MAX_ASK_BYTES,
      },
    },
    tell: {
      method: 'POST',
      expose: ['HTTP'],
      path: '/tell',
      desc: 'The app says where its window stands after it was asked.',
      input: z.strictObject({
        request: z.uuid(),
        stands,
        place: place.nullable(),
        /** A person fills in a sheet of the window, so nothing was changed. */
        busy: z.boolean(),
      }),
      output: z.object({ ok: z.literal(true) }),
    },
  });
  return { screen, place, endpoints };
}
