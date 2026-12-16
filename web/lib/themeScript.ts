/**
 * Synchronous inline bootstrap script injected directly after <meta name="color-scheme">.
 * Prevents first-paint theme/density FOUC across Web & Electron desktop static export.
 */
export const ZERO_FOUC_THEME_SCRIPT = `
(function(){
  try {
    var stored = localStorage.getItem('genesis_theme');
    var pref = (stored === 'light' || stored === 'dark' || stored === 'system') ? stored : 'dark';
    var resolved = pref === 'system'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : pref;
    var root = document.documentElement;
    root.setAttribute('data-theme', resolved);
    root.classList.toggle('dark', resolved === 'dark');
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.content = pref === 'system' ? 'light dark' : resolved;
    }
    var density = localStorage.getItem('genesis_density');
    if (density === 'compact' || density === 'comfortable') {
      root.setAttribute('data-density', density);
    }
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.classList.add('dark');
  }
  window.addEventListener('error', function(e) {
    if (e.message && (e.message.includes('ResizeObserver') || e.message.includes('Hydration'))) {
      e.stopImmediatePropagation();
    }
  });
})();
`;
