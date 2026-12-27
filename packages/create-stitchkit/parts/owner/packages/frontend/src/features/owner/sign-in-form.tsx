'use client';

import { type OwnerSession, ownerContract, SignInSchema } from '@app/shared';
import { useTranslations } from 'next-intl';
import { ApiError, createClient } from 'stitchkit';
import { Button, Field, Input, useForm } from '@/components/ui';

const ownerApi = createClient(ownerContract, { baseUrl: '/api' });

export function SignInForm({ onChange }: { onChange: (session: OwnerSession) => void }) {
  const t = useTranslations('Owner');
  const form = useForm({
    schema: SignInSchema,
    wording: t,
    send: async (input) => onChange(await ownerApi.signIn(input)),
    failed: (error) =>
      t(ApiError.is(error) && error.status === 429 ? 'tooMany' : 'noAnswer'),
  });

  return (
    <form className='grid w-full max-w-sm gap-4' {...form.props}>
      <Field label={t('password')} {...form.field('password')}>
        <Input
          autoComplete='current-password'
          type='password'
          {...form.control('password')}
        />
      </Field>
      {form.failure ? (
        <p className='text-destructive text-sm' role='alert'>
          {form.failure}
        </p>
      ) : null}
      <Button className='justify-self-start' variant='primary' {...form.submit}>
        {t('signIn')}
      </Button>
    </form>
  );
}
