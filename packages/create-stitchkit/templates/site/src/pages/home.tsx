import { offers, priceIn, site } from '../content/content';
import type { PageProps } from '../pages';

export function Home({ language, words }: PageProps) {
  const { home, pages } = words;
  return (
    <div className='grid gap-20'>
      <section className='grid max-w-2xl gap-6'>
        <h1 className='text-balance font-semibold text-4xl tracking-tight sm:text-6xl'>
          {pages.home.title}
        </h1>
        <p className='text-lg text-muted'>{home.lead}</p>
        <a className='button justify-self-start' href='#contact'>
          {home.action}
        </a>
      </section>

      <section aria-labelledby='offers' className='grid gap-8'>
        <h2 className='font-semibold text-2xl' id='offers'>
          {home.offers}
        </h2>
        <ul className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
          {offers.map((offer) => (
            <li className='grid content-start gap-3' key={offer.photo}>
              <img
                alt=''
                className='aspect-[4/3] w-full rounded-xl object-cover'
                height={600}
                loading='lazy'
                src={offer.photo}
                width={800}
              />
              <h3 className='font-medium text-lg'>{offer.name[language]}</h3>
              <p className='text-muted'>{offer.text[language]}</p>
              <p className='font-medium'>{priceIn(language, offer.price)}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className='grid scroll-mt-8 gap-4' id='contact'>
        <h2 className='font-semibold text-2xl'>{home.contact}</h2>
        <p className='text-muted'>{home.contactLead}</p>
        <p className='flex flex-wrap gap-x-8 gap-y-2 text-lg'>
          <a className='link' href={`mailto:${site.email}`}>
            {site.email}
          </a>
          <a className='link' href={`tel:${site.phone.replaceAll(' ', '')}`}>
            {site.phone}
          </a>
        </p>
      </section>
    </div>
  );
}
