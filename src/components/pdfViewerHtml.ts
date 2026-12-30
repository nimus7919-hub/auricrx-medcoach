/**
 * HTML for the in-app PDF viewer (react-native-webview + PDF.js).
 *
 * Why this exists: the old inline template was corrupted by an i18n sweep (`</styl${t(...)}` left the
 * <style> tag unclosed, so the page rendered blank) and any file name containing "document" or "id"
 * (e.g. "Lab Results - PDF Document") was routed to that broken template. The PDF bytes were also
 * passed as a huge data: URL inside a JS string literal.
 *
 * Now: one well-formed template, PDF bytes passed as base64 and decoded in the page, every interpolated
 * value JSON-escaped, and load/render failures posted back to React Native so the native error/retry UI
 * shows instead of a blank page.
 */
export const PDFJS_VERSION = '3.11.174';
export const PDFJS_BASE = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/`;
/** WebView baseUrl: same origin as the PDF.js worker, so the real worker (not the fake one) is used. */
export const PDF_VIEWER_BASE_URL = 'https://cdnjs.cloudflare.com/';

export interface PdfViewerHtmlInput {
  /** Raw base64 of the PDF (local files). */
  base64?: string | null;
  /** http(s) URL of the PDF (remote files). */
  url?: string | null;
  loadingText: string;
}

const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));

export function buildPdfViewerHtml({ base64, url, loadingText }: PdfViewerHtmlInput): string {
  const source = base64 ? { base64 } : { url: url || '' };
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0">
<script src="${PDFJS_BASE}pdf.min.js"></script>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { background: #f8f9fa; font-family: Arial, sans-serif; }
  #pdf-viewer { display: flex; flex-direction: column; align-items: center; padding: 12px 8px 24px; }
  canvas { width: 100%; max-width: 900px; height: auto; background: #fff; margin: 8px 0; box-shadow: 0 2px 8px rgba(0,0,0,0.18); border-radius: 4px; }
  .loading { color: #555; text-align: center; padding: 40px 16px; }
</style>
</head>
<body>
<div id="pdf-viewer"><div class="loading">${escapeHtml(loadingText)}</div></div>
<script>
(function () {
  var post = function (msg) { try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(msg)); } catch (e) {} };
  if (typeof pdfjsLib === 'undefined') { post({ type: 'error', code: 'PDFJS_UNAVAILABLE' }); return; }
  pdfjsLib.GlobalWorkerOptions.workerSrc = ${json(`${PDFJS_BASE}pdf.worker.min.js`)};
  var source = ${json(source)};
  var params = { verbosity: 0 };
  if (source.base64) {
    var raw = atob(source.base64); var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    params.data = bytes;
  } else { params.url = source.url; }
  pdfjsLib.getDocument(params).promise.then(function (pdf) {
    var container = document.getElementById('pdf-viewer');
    container.innerHTML = '';
    var chain = Promise.resolve();
    for (var n = 1; n <= pdf.numPages; n++) {
      (function (pageNum) {
        chain = chain.then(function () {
          return pdf.getPage(pageNum).then(function (page) {
            var viewport = page.getViewport({ scale: 2 });
            var canvas = document.createElement('canvas');
            canvas.width = viewport.width; canvas.height = viewport.height;
            container.appendChild(canvas);
            return page.render({ canvasContext: canvas.getContext('2d'), viewport: viewport }).promise;
          });
        });
      })(n);
    }
    return chain.then(function () { post({ type: 'rendered', pages: pdf.numPages }); });
  }).catch(function (error) {
    post({ type: 'error', code: (error && error.name) || 'PDF_LOAD_FAILED' });
  });
})();
</script>
</body>
</html>`;
}
