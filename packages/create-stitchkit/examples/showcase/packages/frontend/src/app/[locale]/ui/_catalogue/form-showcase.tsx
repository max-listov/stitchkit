'use client';

import { useRef, useState } from 'react';
import { ApiError } from 'stitchkit';
import { z } from 'zod';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Textarea,
  useForm,
} from '@/components/ui';

const MessageSchema = z.object({
  name: z.string().trim().min(1, 'Write your name').max(80, 'At most 80 characters'),
  message: z.string().trim().min(1, 'Write a message'),
});

/**
 * A form with a server that lives in the page: it knows one taken name, and its first
 * answer about the word `lost` never arrives although the message did.
 */
export function FormShowcase() {
  const stored = useRef(new Map<string, string>());
  const [count, setCount] = useState(0);
  const form = useForm({
    schema: MessageSchema,
    send: async ({ name, message }, key) => {
      if (name === 'Ada') {
        throw new ApiError('VALIDATION_ERROR', {
          status: 400,
          details: { issues: [{ path: 'name', message: 'Ada has already written' }] },
        });
      }
      const isNew = !stored.current.has(key);
      stored.current.set(key, message);
      setCount(stored.current.size);
      if (isNew && message === 'lost') throw new ApiError('NETWORK_ERROR');
    },
    failed: () => 'The server did not answer. Your words are still here, try again.',
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>A form over a schema</CardTitle>
        <CardDescription>
          Send it empty, sign it as Ada, or write “lost” and send that twice.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form aria-label='Message' className='grid gap-4' {...form.props}>
          <Field label='Your name' {...form.field('name')}>
            <Input autoComplete='off' {...form.control('name')} />
          </Field>
          <Field label='Your message' {...form.field('message')}>
            <Textarea {...form.control('message')} />
          </Field>
          {form.failure ? (
            <p className='text-destructive text-sm' role='alert'>
              {form.failure}
            </p>
          ) : null}
          <div className='flex items-center gap-4'>
            <Button variant='primary' {...form.submit}>
              Send
            </Button>
            {/* Not an `<output>`: a form writes its own text there when it is cleared. */}
            <p className='text-muted-foreground text-sm' role='status'>
              Stored: {count}
            </p>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
