import type { ComponentProps, ReactNode } from 'react';

/** A label, its field and what is wrong with it. */
export function Field(props: {
  label: string;
  htmlFor: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className='grid gap-2'>
      <label className='font-medium' htmlFor={props.htmlFor}>
        {props.label}
      </label>
      {props.children}
      {props.error ? (
        <p className='text-danger text-sm' id={`${props.htmlFor}-message`}>
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

export function Input(props: ComponentProps<'input'>) {
  return <input className='field' {...props} />;
}

export function TextArea(props: ComponentProps<'textarea'>) {
  return <textarea className='field min-h-32' {...props} />;
}

export function Button(props: ComponentProps<'button'>) {
  return <button className='button justify-self-start' type='button' {...props} />;
}
