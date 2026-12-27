import { hydrateRoot } from 'react-dom/client';
import { Layout } from './layout';
import { pages, placeOf, propsOf } from './pages';

// The page is already there, as text. This makes its buttons and fields answer.
const { language, page } = placeOf(location.pathname);
const root = document.getElementById('page');
// `404.html` stands at any address, in the first language.
if (root && page !== 'notFound') {
  const { Page } = pages[page];
  const props = propsOf(language);
  hydrateRoot(
    root,
    <Layout {...props} page={page}>
      <Page {...props} />
    </Layout>,
  );
}
