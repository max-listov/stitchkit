'use client';

import { InquiryFormSchema, inquiriesContract } from '@app/shared';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ApiError, createClient } from 'stitchkit';
import { Button, Field, Input, Textarea, useForm } from '@/components/ui';

const inquiriesApi = createClient(inquiriesContract, { baseUrl: '/api' });

/** The form for a visitor. It can stand on any page. */
export function InquiryForm() {
  const t = useTranslations('Inquiries');
  const [received, setReceived] = useState(false);
  const form = useForm({
    schema: InquiryFormSchema,
    wording: t,
    async send(words, key) {
      setReceived(false);
      await inquiriesApi.send({ ...words, key });
      setReceived(true);
    },
    failed: (error) =>
      t(ApiError.is(error) && error.status === 429 ? 'tooMany' : 'noAnswer'),
  });

  return (
    <form aria-label={t('title')} className='grid w-full max-w-lg gap-4' {...form.props}>
      <Field label={t('name')} {...form.field('name')}>
        <Input autoComplete='name' {...form.control('name')} />
      </Field>
      <Field label={t('contact')} {...form.field('contact')}>
        <Input autoComplete='email' {...form.control('contact')} />
      </Field>
      <Field label={t('message')} {...form.field('message')}>
        <Textarea {...form.control('message')} />
      </Field>
      {form.failure ? (
        <p className='text-destructive text-sm' role='alert'>
          {form.failure}
        </p>
      ) : null}
      <Button className='justify-self-start' variant='primary' {...form.submit}>
        {t('send')}
      </Button>
      <p role='status'>{received ? t('thanks') : null}</p>
    </form>
  );
}
