import type { PageProps } from '../pages';

export function NotFound({ words, link }: PageProps) {
  const { title, description } = words.pages.notFound;
  return (
    <div className='grid gap-6'>
      <h1 className='font-semibold text-4xl tracking-tight'>{title}</h1>
      <p className='text-muted'>{description}</p>
      <a className='button justify-self-start' href={link('home')}>
        {words.toHome}
      </a>
    </div>
  );
}
