'use client';

import { type ComponentProps, type FormEvent, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ApiError } from 'stitchkit';
import { z } from 'zod';

/** What the API says about a field it refused, in the words of the same schema. */
const RefusedFieldsSchema = z.object({
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
});

type Errors = Partial<Record<string, string>>;

/** One error for a field, the first: the rest of them are about the same words. */
function errorsOf(issues: readonly { field: string; message: string }[]): Errors {
  const errors: Errors = {};
  for (const { field, message } of issues) errors[field] ??= message;
  return errors;
}

function refusedByServer(error: unknown): Errors {
  const refused = RefusedFieldsSchema.safeParse(
    ApiError.is(error) ? error.details : undefined,
  );
  if (!refused.success) return {};
  return errorsOf(
    refused.data.issues.map(({ path, message }) => ({
      field: path.split('.')[0] ?? path,
      message,
    })),
  );
}

/** The first control, in the order of the page, that has an error. */
function firstRefused(form: HTMLFormElement, errors: Errors): HTMLElement | undefined {
  for (const element of form.elements) {
    const name = element.getAttribute('name');
    if (element instanceof HTMLElement && name && errors[name] !== undefined)
      return element;
  }
  return undefined;
}

/** `crypto.randomUUID` is absent on a page opened over plain HTTP from another machine. */
function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface FormSettings<Schema extends z.ZodObject> {
  /** The schema the server checks with, so a rule and its wording are written once. */
  schema: Schema;
  /**
   * Sends what passed the schema. `key` stays the same while the same words are sent
   * again, so a server that keeps it stores one of them, not two.
   */
  send(input: z.output<Schema>, key: string): Promise<void>;
  /** The words for a message of the schema, where the message is a name of them. */
  wording?(message: string): string;
  /** What to say when it did not arrive. */
  failed(error: unknown): string;
}

/**
 * A form over a schema: an error beside its field, one request at a time, and the words of
 * a person kept until the server has them.
 *
 * ```tsx
 * const form = useForm({ schema, send, failed });
 * <form {...form.props}>
 *   <Field label='Name' {...form.field('name')}>
 *     <Input {...form.control('name')} />
 *   </Field>
 *   <Button {...form.submit}>Send</Button>
 * </form>
 * ```
 */
export function useForm<Schema extends z.ZodObject>(settings: FormSettings<Schema>) {
  const id = useId();
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string>();
  const [sending, setSending] = useState(false);
  const isSending = useRef(false);
  const attempt = useRef({ words: '', key: '' });

  /** Shows the errors and puts the person where the first of them is; `false` when no field has one. */
  function refuse(form: HTMLFormElement, refused: Errors): boolean {
    const first = firstRefused(form, refused);
    if (!first) return false;
    // On the page before the focus moves, so a screen reader finds the error with the field.
    flushSync(() => setErrors(refused));
    first.focus();
    return true;
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (isSending.current) return;
    const form = event.currentTarget;
    setFailure(undefined);
    const input = settings.schema.safeParse(Object.fromEntries(new FormData(form)));
    if (!input.success) {
      const refused = input.error.issues.map(({ path, message }) => ({
        field: String(path[0]),
        message,
      }));
      if (!refuse(form, errorsOf(refused))) setFailure(settings.failed(input.error));
      return;
    }
    setErrors({});

    const words = JSON.stringify(input.data);
    if (attempt.current.words !== words) attempt.current = { words, key: newKey() };
    isSending.current = true;
    setSending(true);
    try {
      await settings.send(input.data, attempt.current.key);
      attempt.current = { words: '', key: '' };
      form.reset();
    } catch (error) {
      if (!refuse(form, refusedByServer(error))) setFailure(settings.failed(error));
    } finally {
      isSending.current = false;
      setSending(false);
    }
  }

  const submitButton: ComponentProps<'button'> = {
    type: 'submit',
    'aria-disabled': sending,
  };

  return {
    /** For `<form>`: the browser's own bubbles stay out of the way. */
    props: { noValidate: true, onSubmit: submit },
    /** For `<Field>` around a control. */
    field: (name: keyof z.input<Schema> & string) => ({
      htmlFor: `${id}-${name}`,
      ...(errors[name] !== undefined && {
        error: settings.wording?.(errors[name]) ?? errors[name],
      }),
    }),
    /** For the control itself: a screen reader reads the error together with the field. */
    control: (name: keyof z.input<Schema> & string) => ({
      id: `${id}-${name}`,
      name,
      ...(errors[name] !== undefined && {
        'aria-describedby': `${id}-${name}-message`,
        'aria-invalid': true,
      }),
    }),
    /** For the button: it stays in focus while the words are on their way. */
    submit: submitButton,
    failure,
    sending,
  };
}
