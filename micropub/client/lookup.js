/**
 * Looks up films and series on Wikidata: no key, and free to keep (CC0).
 *
 * Asked from the phone, not the Worker, which shares its addresses with others
 * and would run into their rate limits. If Wikidata is down, or doesn't have
 * it, the same fields can be filled in by hand.
 */

const API = 'https://www.wikidata.org/w/api.php';

async function ask(params) {
  const query = { origin: '*', format: 'json', formatversion: '2', ...params };
  const response = await fetch(`${API}?${new URLSearchParams(query)}`);
  if (response.status === 429) throw new Error('Wikidata wants a minute’s rest. Try again, or fill it in yourself.');
  if (!response.ok) throw new Error('Wikidata isn’t answering. Try again, or fill it in yourself.');
  return response.json();
}

/** Films and series with a title like this, best known first: [{ id, title, about }]. */
export async function search(title) {
  // P4947 and P4983 are TMDB's numbers for a film and a series. Having one is a
  // better test than Wikidata's own types, of which there are dozens.
  const { query } = await ask({
    action: 'query',
    generator: 'search',
    gsrsearch: `${title.replace(/["\\:|]/g, ' ')} haswbstatement:P4947|P4983`,
    gsrnamespace: '0',
    gsrlimit: '50',
    prop: 'pageprops',
    ppprop: 'wb-sitelinks',
  });
  const pages = query?.pages ?? [];
  if (pages.length === 0) return [];

  const terms = await ask({
    action: 'wbgetentities',
    ids: pages.map((page) => page.title).join('|'),
    props: 'labels|aliases|descriptions',
    languages: 'en|mul',
    languagefallback: '1', // many titles are only given once, for every language
  });
  const wanted = plain(title);
  return pages
    .map(({ title: id, pageprops }) => {
      const { labels, aliases, descriptions } = terms.entities[id];
      const name = labels?.en?.value ?? '';
      const others = Object.values(aliases ?? {}).flat().map(({ value }) => value);
      return {
        id,
        title: name,
        about: descriptions?.en?.value ?? '',
        // By the name it goes by, then by another one.
        match: plain(name) === wanted ? 2 : others.some((other) => plain(other) === wanted) ? 1 : 0,
        // In how many languages Wikipedia has an article on it.
        fame: Number(pageprops?.['wb-sitelinks'] ?? 0),
      };
    })
    .filter((found) => found.title)
    .sort((a, b) => b.match - a.match || b.fame - a.fame)
    .slice(0, 6)
    .map(({ id, title: name, about }) => ({ id, title: name, about }));
}

/** What a post records about one of them. */
export async function details({ id, title, about }) {
  const { entities } = await ask({ action: 'wbgetentities', ids: id, props: 'claims|sitelinks', sitefilter: 'enwiki' });
  const { claims, sitelinks } = entities[id];
  const values = (property) =>
    (claims[property] ?? []).filter(({ rank }) => rank !== 'deprecated').map(({ mainsnak }) => mainsnak.datavalue?.value).filter(Boolean);

  const [film] = values('P4947');
  const [series] = values('P4983');
  const medium = film ? 'film' : 'series';
  // Released, or for a series first shown. Times look like +1995-12-15T00:00:00Z.
  const years = [...values('P580'), ...values('P577')].map(({ time }) => time.slice(1, 5)).sort();
  const makers = values(medium === 'film' ? 'P57' : 'P170').slice(0, 3).map((maker) => maker.id);
  // Wikipedia, or TMDB for what it has no article on: search() only finds what
  // TMDB has.
  const article = sitelinks?.enwiki?.title;
  return {
    medium,
    title,
    year: years[0] ?? about.match(/\b(18|19|20)\d\d\b/)?.[0] ?? '',
    by: makers.length > 0 ? await names(makers) : '',
    url: article ? `https://en.wikipedia.org/wiki/${encodeURIComponent(article.replaceAll(' ', '_'))}` : `https://www.themoviedb.org/${film ? `movie/${film}` : `tv/${series}`}`,
    wikidata: id,
  };
}

async function names(ids) {
  const { entities } = await ask({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels', languages: 'en', languagefallback: '1' });
  const found = ids.map((id) => entities[id]?.labels?.en?.value).filter(Boolean);
  return new Intl.ListFormat('en').format(found);
}

const plain = (name) => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
