import { windowRefusal } from './refusals';

const LISTED = 20;
const plain = (text: string) => text.trim().toLocaleLowerCase();

/** Something the window can open by its name. */
export interface MacosWindowItem {
  readonly id: string;
  /** What a person reads. */
  readonly name: string;
  /** Other names that find it too. */
  readonly aliases?: readonly string[];
}

/**
 * The one item that somebody named in words: by its ID or its whole name, and otherwise by a part of
 * the name. A name that fits several opens none of them, and each refusal says what there is. Without a
 * name it is the only one, for a screen that shows nothing without one.
 */
export function findMacosWindowItem<TItem extends MacosWindowItem>(
  items: readonly TItem[],
  named: string | undefined,
): TItem {
  if (named === undefined) {
    const [only, ...more] = items;
    if (only !== undefined && more.length === 0) return only;
    throw windowRefusal('ITEM_NEEDED', 'Say which one to open, by its name or ID.', {
      hint: listOf(items),
    });
  }
  const asked = plain(named);
  const namesOf = ({ id, name, aliases = [] }: TItem) =>
    [id, name, ...aliases].map(plain);
  const exact = items.filter((item) => namesOf(item).includes(asked));
  const found = exact.length
    ? exact
    : items.filter((item) => asked && namesOf(item).some((name) => name.includes(asked)));
  const [only, ...more] = found;
  if (only === undefined)
    throw windowRefusal('ITEM_NOT_FOUND', `Nothing here has the name “${named}”.`, {
      hint: listOf(items),
    });
  if (more.length > 0)
    throw windowRefusal(
      'ITEM_NOT_CLEAR',
      `Several things have the name “${named}”. Name one by its ID.`,
      { hint: listOf(found) },
    );
  return only;
}

function listOf(items: readonly MacosWindowItem[]): string {
  if (items.length === 0) return 'There is nothing to open yet.';
  const listed = items.slice(0, LISTED).map(({ id, name }) => `${name} (${id})`);
  const rest = items.length - listed.length;
  return `There is: ${listed.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`;
}
