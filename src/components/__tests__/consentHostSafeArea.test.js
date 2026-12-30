const fs = require('fs');
const path = require('path');

describe('ConsentHost (Privacy / consent screen) safe-area layout', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'ConsentHost.tsx'), 'utf8');

  it('uses the top safe-area inset instead of a fixed top padding', () => {
    expect(source).toContain('useSafeAreaInsets');
    expect(source).toMatch(/paddingTop:\s*Math\.max\(insets\.top,\s*0\)/);
    expect(source).not.toMatch(/paddingTop:\s*60/);
  });

  it('draws the modal edge-to-edge so the inset is the only offset', () => {
    expect(source).toMatch(/<Modal visible=\{visible\} statusBarTranslucent/);
  });
});
