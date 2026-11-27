import { renderNativeSearchPage } from "../dist/browser.js";

// No external search or credentials: verify Chromium executes a document supplied
// exclusively through the same injected transport used by the application.
const visited = [];
const result = await renderNativeSearchPage({
  provider: "google",
  homeUrl: "https://www.google.com/",
  url: "https://www.google.com/search?q=skoob-local-smoke",
}, async input => {
  visited.push(String(input));
  return new Response('<html><body><a href="https://example.com"><h3>Browser smoke</h3></a>'
    + '<div id="executed"></div><script>document.getElementById("executed").textContent="JavaScript ready"</script></body></html>',
    { status: 200, headers: { "content-type": "text/html" } });
}, AbortSignal.timeout(30_000));
if (!visited.some(url => url.includes("skoob-local-smoke")) || !result.html.includes('id="executed">JavaScript ready')) {
  throw new Error("Browser transport or document execution smoke failed");
}
console.log("Chromium launch, injected transport, JavaScript execution and teardown passed");
