import type { PageProps } from '../pages';

export function Privacy({ words }: PageProps) {
  return (
    <article className='grid max-w-2xl gap-6'>
      <h1 className='font-semibold text-4xl tracking-tight'>
        {words.pages.privacy.title}
      </h1>
      {words.privacy.map((paragraph) => (
        <p key={paragraph}>{paragraph}</p>
      ))}
    </article>
  );
}
