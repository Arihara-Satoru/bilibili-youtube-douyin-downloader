import * as bili from './bilibili.mjs';

export function currentPage(href = location.href, root = document) {
  const url = new URL(href);
  if (url.origin === 'https://www.bilibili.com') return bili.videoPage(href);
  if (url.origin === 'https://www.youtube.com' || url.origin === 'https://m.youtube.com') {
    const id = url.pathname === '/watch' ? url.searchParams.get('v')
      : /^\/(?:shorts|live)\/([^/]+)/.exec(url.pathname)?.[1];
    if (!id || !/^[\w-]{11}$/.test(id)) return null;
    return { site: 'YouTube', id, key: 'yt/' + id, shorts: url.pathname.startsWith('/shorts/') };
  }
  if (url.origin === 'https://www.douyin.com') {
    const active = root.querySelector('[data-e2e="feed-active-video"]');
    const id = url.searchParams.get('modal_id') || /^\/video\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1]
      || /\bvideo_(\d+)\b/.exec(active?.className)?.[1] || url.searchParams.get('vid');
    if (!id || !/^\d+$/.test(id)) return null;
    return { site: '抖音', id, key: 'dy/' + id };
  }
  return null;
}

export function playerFor(source, root = document) {
  if (!source.site) return root.querySelector('#playerWrap video, #bilibili-player video, .bpx-player-video-wrap video');
  if (source.site === '抖音') {
    const active = root.querySelector('[data-e2e="feed-active-video"]');
    const id = /\bvideo_(\d+)\b/.exec(active?.className)?.[1];
    if (id && id !== source.id) return null;
    if (active) return active.querySelector('video');
    const exact = root.querySelector('.video_' + source.id + ' video, [data-aweme-id="' + source.id + '"] video');
    if (exact) return exact;
    const players = root.querySelectorAll('.xgplayer video');
    return players.length === 1 ? players[0] : null;
  }
  if (source.shorts) {
    return root.querySelector('ytd-reel-video-renderer[is-active] video, ytm-reel-item-renderer[is-active] video')
      ?? root.querySelector('#shorts-player video, #movie_player video');
  }
  return root.querySelector('#movie_player video') ?? root.querySelector('video.html5-main-video');
}

const adSelector = '.ad-showing, .ad-interrupting';

function matchesPlayer(source, player, src) {
  return currentPage()?.key === source.key && playerFor(source) === player && player?.currentSrc === src;
}

function checkPlayer(source, player, src = player?.currentSrc) {
  if (!matchesPlayer(source, player, src)) {
    throw new Error('视频已切换，请重新打开下载面板。');
  }
  if (!player || !player.videoWidth || !player.videoHeight || player.readyState < 2) {
    throw new Error('请先播放视频，等画面出现后再重新读取。');
  }
  if (player.closest(adSelector)) throw new Error('请等广告结束后重新读取。');
  if (player.mediaKeys) throw new Error('当前视频使用了受保护的播放方式，无法保存。');
  if (!Number.isFinite(player.duration) || player.duration <= 0) throw new Error('请打开有固定时长的视频。');
}

function youtubeFormats(id, root) {
  for (const script of root.scripts) {
    if (script.src) continue;
    const json = /(?:var\s+)?ytInitialPlayerResponse\s*=\s*(\{.*\})\s*;?\s*$/s.exec(script.textContent)?.[1];
    if (!json) continue;
    try {
      const response = JSON.parse(json);
      if (response.videoDetails?.videoId !== id) continue;
      const formats = response.streamingData?.adaptiveFormats;
      return Array.isArray(formats) ? formats : [];
    } catch {
      // A watch page can also contain JavaScript assignments instead of plain JSON.
    }
  }
  return [];
}

function directStreams(source, player) {
  if (source.site === '抖音') {
    if (!player.currentSrc.startsWith('https://')) return [];
    const url = new URL(player.currentSrc);
    if (!url.hostname.endsWith('.douyinvod.com') || url.pathname.endsWith('.m3u8') || url.port) return [];
    return [{ url: url.href, width: player.videoWidth, height: player.videoHeight }];
  }
  return youtubeFormats(source.id, document).filter((format) => {
    if (!/^video\/(mp4|webm)\b/.test(format?.mimeType) || format.audioQuality || format.drmFamilies) return false;
    if (!format.url || !URL.canParse(format.url)) return false;
    const url = new URL(format.url);
    return url.protocol === 'https:' && !url.port && url.hostname.endsWith('.googlevideo.com') && url.pathname === '/videoplayback';
  }).sort((a, b) => b.width * b.height - a.width * a.height || b.fps - a.fps);
}

export async function loadVideo(source) {
  if (!source.site) return bili.loadVideo(source);
  const player = playerFor(source);
  checkPlayer(source, player);
  const title = source.site === '抖音'
    ? player.closest('[data-e2e="feed-active-video"]')?.querySelector('[data-e2e="video-desc"]')?.innerText
      || document.querySelector('h1')?.innerText || document.title
    : document.title.replace(/^\(\d+\)\s*| - YouTube$/g, '');
  const qualities = [];
  for (const { url, width, height } of directStreams(source, player)) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) continue;
    const key = 'direct/' + width + 'x' + height;
    if (!qualities.some(q => q.key === key)) qualities.push({ key, url, label: '直接下载 · ' + width + ' × ' + height });
  }
  const { videoWidth, videoHeight } = player;
  const original = Math.min(videoWidth, videoHeight);
  for (const size of [original, 1080, 720, 480].filter((s, i) => i === 0 || s < original)) {
    const width = 2 * Math.round(videoWidth * size / original / 2);
    const height = 2 * Math.round(videoHeight * size / original / 2);
    const label = size === original ? '播放画质' : '缩小至';
    qualities.push({ key: 'player/' + width + 'x' + height, label: label + ' · ' + width + ' × ' + height, width, height });
  }
  return {
    title: title.trim().replace(/\s+/g, ' ') || source.site,
    duration: player.duration, player, videoWidth, videoHeight, qualities,
    src: player.currentSrc,
  };
}

export async function pictureSource(source, video, quality) {
  if (!source.site) return { videoFile: await bili.fetchVideo(source, video.cid, quality.key) };
  const { player, src } = video;
  checkPlayer(source, player, src);
  if (quality.url) return { videoUrl: quality.url };
  if (quality.width > player.videoWidth + 1 || quality.height > player.videoHeight + 1) {
    throw new Error('播放画质已变化，请重新打开面板读取分辨率。');
  }
  return { playback: {
    player, quality,
    check: () => checkPlayer(source, player, src),
    canControl: () => matchesPlayer(source, player, src) && !player.closest(adSelector),
  } };
}
