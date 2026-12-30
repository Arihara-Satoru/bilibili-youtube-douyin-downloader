import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { fetchVideo, loadVideo, videoPage } from './bilibili.mjs';
import { currentPage, loadVideo as loadPageVideo, pictureSource, playerFor } from './platforms.mjs';
import { clipRange, clock, exportMedia, parseTime, waitForFrame, writeFrames } from './media.mjs';
import { ALL_FORMATS, BlobSource, Input } from './vendor/mediabunny.mjs';

const manifest = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url), 'utf8'));
for (const name of Object.values(manifest.icons)) {
  assert.equal(readFileSync(new URL(name, import.meta.url)).toString('ascii', 1, 4), 'PNG');
}

const [entry] = manifest.content_scripts;
assert.deepEqual(entry.matches, ['https://www.bilibili.com/video/*', 'https://www.youtube.com/*', 'https://m.youtube.com/*', 'https://www.douyin.com/*']);
const active = { className: 'sliderVideo video_1234567890123456789', querySelector: () => 'active player' };
const feed = { querySelector: () => active };
const dy = currentPage('https://www.douyin.com/jingxuan', feed);
assert.equal(dy.id, '1234567890123456789');
assert.equal(playerFor(dy, feed), 'active player');
assert.equal(playerFor(currentPage('https://www.douyin.com/?modal_id=123', feed), feed), null);
assert.equal(currentPage('https://www.douyin.com/video/123', feed).id, '123');
assert.equal(currentPage('https://www.youtube.com/watch?v=example_123&t=2', feed).key, 'yt/example_123');
assert.equal(currentPage('https://m.youtube.com/shorts/example_123', feed).key, 'yt/example_123');
assert.equal(currentPage('https://www.youtube.com/', feed), null);
assert.equal(currentPage('https://www.youtube.com.example/watch?v=example_123', feed), null);

const player = {
  videoWidth: 1920, videoHeight: 1080, readyState: 4, duration: 20,
  currentSrc: 'blob:https://www.youtube.com/local', closest: () => null,
};
const metadata = {
  videoDetails: { videoId: 'example_123' },
  streamingData: { adaptiveFormats: [
    { mimeType: 'audio/mp4', url: 'https://test.googlevideo.com/videoplayback' },
    { mimeType: 'video/mp4', width: 1280, height: 720, url: 'https://test.googlevideo.com/videoplayback' },
    { mimeType: 'video/mp4', width: 3840, height: 2160, url: 'https://googlevideo.com.example/videoplayback' },
  ] },
};
globalThis.location = { href: 'https://www.youtube.com/watch?v=example_123' };
globalThis.document = {
  title: '示例 - YouTube',
  querySelector: () => player,
  scripts: [{ textContent: 'var ytInitialPlayerResponse = ' + JSON.stringify(metadata) + ';' }],
};
try {
  const source = currentPage();
  const result = await loadPageVideo(source);
  assert.deepEqual(result.qualities.map(q => q.key), ['direct/1280x720', 'player/1920x1080', 'player/1280x720', 'player/854x480']);
  const picture = await pictureSource(source, result, result.qualities[1]);
  assert.equal(picture.playback.player, player);
  location.href = 'https://www.youtube.com/shorts/abcdefghijk';
  assert.throws(picture.playback.check, /已切换/);
  assert.ok((await loadPageVideo(currentPage())).qualities.every(q => !q.url));
  player.mediaKeys = {};
  await assert.rejects(loadPageVideo(currentPage()), /受保护/);
} finally {
  delete globalThis.location;
  delete globalThis.document;
}
const entryButton = { addEventListener() {}, setAttribute() {} };
let preferredToolbar;
let fallbackToolbar;
let updateToolbar;
let updateVisibility;
let mounts = 0;
const toolbar = (preferred) => ({
  isConnected: true,
  matches: () => preferred,
  append(button) {
    mounts++;
    Object.assign(button, { parentElement: this, isConnected: true });
  },
});
const body = toolbar(false);
runInNewContext(readFileSync(new URL(entry.js[0], import.meta.url), 'utf8'), {
  location: { hostname: 'www.bilibili.com' },
  document: {
    body,
    documentElement: {},
    createElement: () => entryButton,
    querySelector: () => preferredToolbar,
    getElementById: () => fallbackToolbar,
  },
  MutationObserver: class {
    constructor(callback) { updateToolbar = callback; }
    observe() {}
  },
  IntersectionObserver: class {
    constructor(callback) { updateVisibility = callback; }
    observe() {}
    disconnect() {}
  },
});
assert.equal(entryButton.parentElement, body);
assert.equal(entryButton.textContent, '下载视频');
fallbackToolbar = toolbar(false);
updateToolbar();
assert.equal(entryButton.parentElement, fallbackToolbar);
preferredToolbar = toolbar(true);
updateToolbar();
assert.equal(entryButton.parentElement, preferredToolbar);
updateVisibility([{ target: preferredToolbar, intersectionRatio: 0 }]);
updateToolbar();
assert.equal(entryButton.parentElement, body);
updateVisibility([{ target: preferredToolbar, intersectionRatio: 1 }]);
assert.equal(entryButton.parentElement, preferredToolbar);
preferredToolbar.isConnected = false;
preferredToolbar = toolbar(true);
updateToolbar();
updateToolbar();
assert.equal(entryButton.parentElement, preferredToolbar);
assert.equal(mounts, 6);

assert.equal(parseTime('1:02:03.125'), 3723.125);
assert.equal(clock(3723.125, true), '01:02:03.125');
assert.equal(parseTime('1:02.5'), 62.5);
assert.throws(() => parseTime('01:72'));
assert.throws(() => clipRange('3', '2', 5));
assert.throws(() => clipRange('0', '6', 5));
assert.deepEqual(clipRange('0', '', 2), { start: 0, end: 2, full: true });

const stalled = Object.assign(new EventTarget(), {
  readyState: 4, currentTime: 1.04,
  requestVideoFrameCallback: () => 7,
  cancelVideoFrameCallback: id => assert.equal(id, 7),
});
const originalFrame = globalThis.VideoFrame;
let closed = 0;
globalThis.VideoFrame = class {
  timestamp = closed ? 1033333 : 1000000;
  close() { closed++; }
};
try {
  assert.equal(await waitForFrame(stalled, AbortSignal.timeout(1000), 1), 1.033333);
  assert.equal(closed, 2);
} finally {
  globalThis.VideoFrame = originalFrame;
}

// Hide the tab while waiting for the next frame, then resume at the last encoded timestamp.
const recordingPlayer = Object.assign(new EventTarget(), player, {
  mediaKeys: null, currentTime: 8, paused: true, playbackRate: 1.5,
  pause() { this.paused = true; },
  async play() { this.paused = false; },
  requestVideoFrameCallback(callback) { this.nextFrame = callback; return 1; },
  cancelVideoFrameCallback() { this.nextFrame = undefined; },
});
const canvas = { getContext: () => ({ drawImage() {}, getImageData() {} }) };
const times = [];
const frames = { add: (start, length) => times.push([start, length]), close() {} };
const tick = () => new Promise(resolve => setImmediate(resolve));
const tab = Object.assign(new EventTarget(), { querySelector: () => recordingPlayer });
globalThis.location = { href: 'https://www.youtube.com/watch?v=example_123' };
globalThis.document = tab;
try {
  const { playback } = await pictureSource(currentPage(), {
    player: recordingPlayer, src: recordingPlayer.currentSrc,
  }, { width: 320, height: 180 });
  const save = () => writeFrames(playback, canvas, frames, { start: 2, end: 4 }, AbortSignal.timeout(2000));
  const saving = save();
  await tick();
  recordingPlayer.nextFrame(0, { mediaTime: 3 });
  await tick();
  recordingPlayer.currentTime = 3.1;
  tab.hidden = true;
  tab.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(recordingPlayer.paused, true);
  assert.equal(recordingPlayer.nextFrame, undefined);
  tab.hidden = false;
  tab.dispatchEvent(new Event('visibilitychange'));
  await tick();
  assert.equal(recordingPlayer.currentTime, 3);
  recordingPlayer.nextFrame(0, { mediaTime: 4 });
  await saving;
  assert.deepEqual(times, [[0, 1], [1, 1]]);
  assert.equal(recordingPlayer.currentTime, 8);
  assert.equal(recordingPlayer.playbackRate, 1.5);
  assert.equal(recordingPlayer.paused, true);

  // A site can reuse the same video element and blob URL for another item.
  const switched = save();
  await tick();
  tab.hidden = true;
  tab.dispatchEvent(new Event('visibilitychange'));
  await tick();
  location.href = 'https://www.youtube.com/watch?v=abcdefghijk';
  recordingPlayer.currentTime = 5;
  tab.hidden = false;
  tab.dispatchEvent(new Event('visibilitychange'));
  await assert.rejects(switched, /已切换/);
  assert.equal(recordingPlayer.currentTime, 5);
} finally {
  delete globalThis.location;
  delete globalThis.document;
}

const page = videoPage('https://www.bilibili.com/video/BV1234567890/?p=2');
assert.equal(page.page, 2);
assert.throws(() => videoPage('https://example.org/video/BV1234567890'));
const requests = [];
const stream = { id: 120, mimeType: 'video/mp4', width: 3840, height: 2154, codecs: 'avc1.640033' };
const cdn = 'https://stream.example';
const priorFetch = globalThis.fetch;
globalThis.fetch = async (href, options) => {
  const url = new URL(href);
  requests.push([url.pathname, options.credentials]);
  if (url.pathname.endsWith('/view')) return Response.json({ code: 0, data: {
    title: '示例', pages: [{ page: 1, cid: 1 }, { page: 2, cid: 2, part: '第二段', duration: 2 }],
  } });
  if (url.pathname.endsWith('/playurl')) {
    assert.equal(url.searchParams.get('cid'), '2');
    return Response.json({ code: 0, data: { dash: {
      video: [
        { ...stream, id: 80, width: 1920, height: 1076, baseUrl: `${cdn}/1080` },
        { ...stream, baseUrl: `${cdn}/primary`, backupUrl: [`${cdn}/backup`] },
      ],
      audio: [{ baseUrl: `${cdn}/audio` }],
    } } });
  }
  if (url.pathname === '/backup') return new Response('0000ftyp');
  return new Response('', { status: 403 });
};

try {
  const video = await loadVideo(page);
  assert.equal(video.title, '示例 · P2 第二段');
  assert.deepEqual(video.qualities.map(({ key }) => key), ['120/3840x2154', '80/1920x1076']);
  assert.equal(await (await fetchVideo(page, video.cid, video.qualities[0].key)).text(), '0000ftyp');
  assert.deepEqual(requests, [
    ['/x/web-interface/view', 'include'], ['/x/player/playurl', 'include'],
    ['/x/player/playurl', 'include'], ['/primary', 'omit'], ['/backup', 'omit'],
  ]);
} finally {
  globalThis.fetch = priorFetch;
}

const localFfmpeg = fileURLToPath(new URL('../video-effect-reference/tools/ffmpeg.exe', import.meta.url));
const ffmpeg = process.env.BILI_TEST_FFMPEG || (existsSync(localFfmpeg) ? localFfmpeg : 'ffmpeg');
const videoFile = new Blob([execFileSync(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=darkmagenta:s=128x72:r=8:d=2',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=2', '-c:v', 'libopenh264',
  '-g', '4', '-c:a', 'aac', '-movflags', '+empty_moov+frag_keyframe+negative_cts_offsets',
  '-f', 'mp4', 'pipe:1',
])]);
const audioFile = new Blob([execFileSync(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=1',
  '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
])]);

async function inspect({ file }) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const tracks = await input.getTracks();
    return { types: tracks.map(({ type }) => type), duration: await input.computeDuration() };
  } finally {
    input.dispose();
  }
}

const request = { videoFile, audioFile, videoFormat: 'mkv', audioFormat: 'wav', range: clipRange('0.5', '1.5', 2) };
const [picture, sound] = await exportMedia({ ...request, mode: 'separate' });
assert.equal(picture.extension, 'mkv');
assert.equal(sound.extension, 'wav');
const trimmed = await inspect(picture);
assert.deepEqual(trimmed.types, ['video']);
assert.ok(Math.abs(trimmed.duration - 1) <= 0.125);
assert.deepEqual((await inspect(sound)).types, ['audio']);

const [merged] = await exportMedia({ ...request, mode: 'merge' });
assert.deepEqual((await inspect(merged)).types, ['video', 'audio']);
const [videoOnly] = await exportMedia({ ...request, mode: 'video', videoFormat: 'mp4', range: clipRange('', '', 2) });
assert.deepEqual((await inspect(videoOnly)).types, ['video']);
await assert.rejects(exportMedia({ ...request, mode: 'merge', audioFile: `${cdn}/audio` }), /本地音频/);

console.log('通过：三站入口、抖音作品匹配、YouTube 画质和切换、切页暂停续存、分 P、镜像重试、选段、MP4 静音导出和 MKV/WAV 分轨及合并。');
