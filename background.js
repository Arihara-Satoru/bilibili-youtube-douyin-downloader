chrome.action.onClicked.addListener(async ({ id, url }) => {
  if (id == null) return;

  try {
    const manifest = chrome.runtime.getManifest();
    if (!manifest.content_scripts[0].matches.some((pattern) => url?.startsWith(pattern.slice(0, -1)))) {
      throw new Error('请先打开 B 站、YouTube 或抖音视频页');
    }

    await chrome.scripting.executeScript({
      target: { tabId: id },
      func: async () => {
        const { openPanel } = await import(chrome.runtime.getURL('panel.mjs'));
        await openPanel().catch((error) => alert(error.message));
      },
    });
    await chrome.action.setBadgeText({ tabId: id, text: '' });
    await chrome.action.setTitle({ tabId: id, title: manifest.action.default_title });
  } catch (error) {
    await chrome.action.setBadgeText({ tabId: id, text: '!' });
    await chrome.action.setTitle({ tabId: id, title: error.message });
  }
});
