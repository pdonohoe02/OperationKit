// Turns a title into a URL slug. Known bug: it only swaps single spaces, so
// extra spaces, punctuation and leading/trailing spaces leak into the slug.
export function slugify(text) {
  return text.toLowerCase().replace(/ /g, '-')
}
