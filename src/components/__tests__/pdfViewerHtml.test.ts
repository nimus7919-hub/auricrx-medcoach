import { buildPdfViewerHtml, PDF_VIEWER_BASE_URL, PDFJS_BASE } from '../pdfViewerHtml';

describe('PDF viewer HTML', () => {
  const html = buildPdfViewerHtml({ base64: 'JVBERi0xLjQK', loadingText: 'Cargando PDF' });

  test('is well-formed: the <style> and <head> close (the blank-page bug)', () => {
    expect(html).toMatch(/<style>[\s\S]*<\/style>\s*<\/head>\s*<body>/);
    expect(html).not.toMatch(/<\/styl[^e]/);
    expect(html).not.toContain('${');
    expect(html.indexOf('<div id="pdf-viewer">')).toBeGreaterThan(html.indexOf('<body>'));
  });

  test('passes local PDFs as base64 bytes, not a data: URL in a string literal', () => {
    expect(html).toContain('"base64":"JVBERi0xLjQK"');
    expect(html).toContain('params.data = bytes');
    expect(html).not.toContain('data:application/pdf');
  });

  test('remote PDFs are loaded by URL', () => {
    const remote = buildPdfViewerHtml({ url: 'https://example.com/a.pdf', loadingText: 'Loading' });
    expect(remote).toContain('"url":"https://example.com/a.pdf"');
  });

  test('escapes interpolated text and script-breaking sequences', () => {
    const evil = buildPdfViewerHtml({ url: 'https://x/</script><script>alert(1)</script>', loadingText: '<b>x</b>' });
    expect(evil).not.toContain('</script><script>alert(1)');
    expect(evil).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  test('reports failures back to React Native instead of rendering a blank page', () => {
    expect(html).toContain("post({ type: 'error'");
    expect(html).toContain("post({ type: 'rendered'");
    expect(PDFJS_BASE.startsWith(PDF_VIEWER_BASE_URL)).toBe(true);
  });
});
