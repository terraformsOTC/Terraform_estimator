// tokenUriJson.js — parse a Terraforms tokenURI's JSON, tolerating the v2 renderer's unescaped HTML.
//
// From 2026-12-17 19:04:09 UTC (1639749489 + 157784760: a 5-year constant where the comment above it says 50)
// TokenURI v2 puts the parcel's whole HTML page into `animation_url` unescaped: hundreds of `"` and a `\s`, so
// every v2 parcel's document stops being JSON (proven on a mainnet fork, 2026-11-25 and 2026-12-02). Mathcastles
// can fix it by upgrading the renderer; until then, and whatever they do, this keeps every reader working:
// parse as JSON; if that fails, cut the animation_url value out (it runs from `"animation_url":"` to the last
// `</html>`), parse what is left, and put the HTML back as a plain string. The name, attributes and image are
// untouched by the bug. Anything else that fails to parse still throws the original error.

const KEY = '"animation_url":"';
const END = '</html>';

function parseTokenUriJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const key = text.indexOf(KEY);
    const end = key < 0 ? -1 : text.lastIndexOf(END + '"');
    if (key < 0 || end < key) throw err;
    const from = key + KEY.length;
    const to = end + END.length;
    let doc;
    try {
      doc = JSON.parse(text.slice(0, from) + text.slice(to));
    } catch {
      throw err;
    }
    doc.animation_url = text.slice(from, to);
    return doc;
  }
}

// A tokenURI (`data:application/json;base64,...`) to its document; null if it is some other kind of URI.
function tokenUriDocument(uri) {
  const prefix = 'data:application/json;base64,';
  if (typeof uri !== 'string' || !uri.startsWith(prefix)) return null;
  return parseTokenUriJson(Buffer.from(uri.slice(prefix.length), 'base64').toString('utf8'));
}

module.exports = { parseTokenUriJson, tokenUriDocument };
