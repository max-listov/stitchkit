import { useEffect, useState } from 'react';
import { ApiError, createClient } from 'stitchkit';
import type { Words } from '../content/content';
import { Button, Field, Input, TextArea } from '../ui/controls';
import { inquiriesContract } from './contract';
import { useForm } from './form';
import { InquiryFormSchema } from './schema';

const inquiriesApi = createClient(inquiriesContract, { baseUrl: '/api' });

/** The form of the site. The other ways to write stand beside it, for when it does not work. */
export function InquiryForm({ words }: { words: Words['form'] }) {
  const [works, setWorks] = useState(false);
  const [received, setReceived] = useState(false);
  // Before that nobody listens to the button, and the browser would put the words into the address.
  useEffect(() => setWorks(true), []);

  const form = useForm({
    schema: InquiryFormSchema,
    wording: (message) =>
      Object.entries(words).find(([name]) => name === message)?.[1] ?? message,
    async send(input, key) {
      setReceived(false);
      await inquiriesApi.send({ ...input, key });
      setReceived(true);
    },
    failed: (error) =>
      ApiError.is(error) && error.status === 429 ? words.tooMany : words.noAnswer,
  });

  return (
    <form aria-label={words.title} className='grid max-w-lg gap-5' {...form.props}>
      <Field label={words.name} {...form.field('name')}>
        <Input autoComplete='name' {...form.control('name')} />
      </Field>
      <Field label={words.contact} {...form.field('contact')}>
        <Input autoComplete='email' {...form.control('contact')} />
      </Field>
      <Field label={words.message} {...form.field('message')}>
        <TextArea {...form.control('message')} />
      </Field>
      {form.failure ? (
        <p className='text-danger' role='alert'>
          {form.failure}
        </p>
      ) : null}
      <Button disabled={!works} {...form.submit}>
        {words.send}
      </Button>
      <p role='status'>{received ? words.thanks : null}</p>
    </form>
  );
}
