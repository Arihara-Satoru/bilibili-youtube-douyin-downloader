(() => {
  const button = document.createElement('button');
  button.id = 'bili-export-entry';
  button.type = 'button';
  button.textContent = '下载视频';
  button.title = '打开视频下载面板';
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', async () => {
    try {
      const { openPanel } = await import(chrome.runtime.getURL('panel.mjs'));
      await openPanel();
    } catch (error) {
      alert(error.message);
    }
  });

  if (location.hostname !== 'www.bilibili.com') {
    import(chrome.runtime.getURL('platforms.mjs')).then(({ currentPage }) => {
      function refresh() {
        if (currentPage()) {
          if (!button.isConnected) document.body.append(button);
        } else {
          button.remove();
        }
      }
      window.navigation?.addEventListener('currententrychange', refresh);
      document.addEventListener('yt-navigate-finish', refresh);
      document.addEventListener('playing', refresh, true);
      document.addEventListener('loadedmetadata', refresh, true);
      if (location.hostname === 'www.douyin.com') {
        new MutationObserver(refresh).observe(document.body, {
          subtree: true, attributeFilter: ['data-e2e'],
        });
      }
      refresh();
    });
    return;
  }

  const preferred = '#arc_toolbar_report .video-toolbar-left-main';
  let toolbar;
  let floating = false;
  const visibility = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (entry.target !== toolbar) return;
    floating = entry.intersectionRatio < 0.8;
    mount();
  }, { threshold: 0.8 });

  function mount() {
    if (!toolbar?.isConnected || !toolbar.matches(preferred)) {
      const next = document.querySelector(preferred) ?? document.getElementById('arc_toolbar_report');
      if (next !== toolbar) {
        visibility.disconnect();
        toolbar = next;
        floating = false;
        if (toolbar) visibility.observe(toolbar);
      }
    }
    const parent = toolbar && !floating ? toolbar : document.body;
    if (button.parentElement !== parent) parent.append(button);
  }

  new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
  mount();
})();
