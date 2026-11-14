// Loaded only by the isolated regression server; never bundled in production.
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (String(url).startsWith('https://en.wikipedia.org/w/api.php?')) {
    // Research regressions must not depend on Wikipedia availability or make
    // external requests for their synthetic artist and artwork.
    return Promise.resolve(Response.json({ query: { search: [] } }));
  }
  if (String(url).startsWith('https://api.openai.com/v1/')) {
    if (!process.env.STUDIO_TEST_OPENAI_URL) throw new Error('Mock OpenAI URL required');
    return originalFetch(String(url).replace('https://api.openai.com', process.env.STUDIO_TEST_OPENAI_URL), init);
  }
  return originalFetch(url, init);
};
