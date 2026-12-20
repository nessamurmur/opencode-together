// Quint looks up its Rust evaluator through the GitHub releases API without a
// token, and shared CI runners often hit that API's rate limit. Fetch the
// evaluator once with the workflow token so the ~/.quint cache can save it.
// Run from the repo root after npm ci --prefix quint, with GH_TOKEN set.
const token = process.env.GH_TOKEN
const plainFetch = globalThis.fetch
globalThis.fetch = (url, options = {}) => {
  if (!token || !String(url).startsWith("https://api.github.com/")) return plainFetch(url, options)
  return plainFetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } })
}
const { getRustEvaluatorPath } = require("@informalsystems/quint/dist/src/rust/binaryManager.js")
getRustEvaluatorPath().then(
  (path) => console.log(`Quint evaluator at ${path}`),
  (error) => {
    console.error(error.message)
    process.exit(1)
  },
)
