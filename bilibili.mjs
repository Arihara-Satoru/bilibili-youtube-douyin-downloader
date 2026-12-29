export function videoPage(href) {
  const url = new URL(href);
  const match = /^\/video\/(BV[A-Za-z0-9]+|av\d+)(?:\/|$)/.exec(url.pathname);
  if (url.origin !== 'https://www.bilibili.com' || !match) throw new Error('请先打开 B 站视频页。');

  const id = match[1];
  const page = Number(url.searchParams.get('p') ?? 1);
  const identifier = id.startsWith('BV') ? { bvid: id } : { aid: id.slice(2) };
  return { id, identifier, page, key: `${id}/${page}` };
}

async function getVideoApi(path, params) {
  const query = new URLSearchParams(params);
  const response = await fetch(`https://api.bilibili.com${path}?${query}`, {
    credentials: 'include',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`B 站接口返回 HTTP ${response.status}。`);
  const result = await response.json();
  if (result.code !== 0 || !result.data) throw new Error(result.message || 'B 站没有返回视频信息。');
  return result.data;
}

export async function loadVideo(source) {
  const video = await getVideoApi('/x/web-interface/view', source.identifier);
  const part = video.pages?.find(({ page }) => page === source.page);
  if (!part?.cid || !(part.duration > 0)) throw new Error('找不到当前分 P 的视频信息。');

  const playback = await getPlayback(source, part.cid);
  const choices = Array.from(new Map(videoStreams(playback).map((stream) => [streamKey(stream), stream])).values());
  const labels = new Map(playback.support_formats?.map(({ quality, new_description, display_desc }) => (
    [quality, new_description || display_desc]
  )));
  const qualities = choices.map(({ id, width, height }) => ({
    key: streamKey({ id, width, height }),
    label: `${labels.get(id) || '画质'} · ${width} × ${height}`,
  }));
  if (!qualities.length) throw new Error('B 站没有提供可单独保存的画面流。');
  const title = video.pages.length > 1 ? `${video.title} · P${source.page} ${part.part}` : video.title;
  return { title, poster: video.pic, cid: part.cid, duration: part.duration, qualities };
}

async function getPlayback({ identifier }, cid) {
  const playback = await getVideoApi('/x/player/playurl', { ...identifier, cid, qn: 127, fnval: 4048, fourk: 1 });
  if (Number(playback.is_preview) === 1) throw new Error('当前账号只能预览这条视频。');
  return playback;
}

function streamKey({ id, width, height }) {
  return `${id}/${width}x${height}`;
}

function videoStreams(playback) {
  const isAvc = (stream) => Number(Boolean(stream.codecs?.startsWith('avc1.')));
  return (playback.dash?.video ?? []).filter(({ mimeType, width, height }) => (
    mimeType === 'video/mp4' && width > 0 && height > 0
  )).sort((first, second) => (
    second.width * second.height - first.width * first.height
    || second.id - first.id
    || isAvc(second) - isAvc(first)
  ));
}

export async function fetchVideo(source, cid, selectedQuality) {
  const playback = await getPlayback(source, cid);
  const streams = videoStreams(playback).filter((stream) => streamKey(stream) === selectedQuality);
  if (!streams.length) throw new Error('当前会话已无法取得这档画质，请重新打开面板。');

  const candidates = new Set(streams.flatMap((stream) => [stream.baseUrl, ...(stream.backupUrl ?? [])]));
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.startsWith('https://')) continue;
    try {
      const response = await fetch(candidate, { credentials: 'omit' });
      if (!response.ok) continue;
      // ponytail: Keep the source in a browser Blob. For very long videos, use a range-backed source.
      const file = await response.blob();
      if (await file.slice(4, 8).text() === 'ftyp') return file;
    } catch {
      // The next candidate is another URL for the selected quality.
    }
  }
  throw new Error('暂时无法读取这档画质，请稍后重试。');
}
