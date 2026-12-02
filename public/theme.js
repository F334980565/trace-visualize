(() => {
  const root = document.documentElement;
  const storageKey = 'ci-run-inspector.theme';

  try {
    if (localStorage.getItem(storageKey) === 'light') root.dataset.theme = 'light';
  } catch {
    // The default theme still works when storage is unavailable.
  }

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.querySelector('[data-theme-toggle]');
    const updateButton = () => {
      const next = root.dataset.theme === 'light' ? '深色' : '浅色';
      button.textContent = next;
      button.setAttribute('aria-label', '切换为' + next + '主题');
    };

    button.addEventListener('click', () => {
      const next = root.dataset.theme === 'light' ? 'dark' : 'light';
      root.dataset.theme = next;
      updateButton();
      try {
        localStorage.setItem(storageKey, next);
      } catch {
        // The current page can switch themes without saving the choice.
      }
    });

    updateButton();
    button.disabled = false;
  });
})();
