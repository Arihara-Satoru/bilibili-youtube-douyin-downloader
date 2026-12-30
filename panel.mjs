import { currentPage, loadVideo, pictureSource, playerFor } from './platforms.mjs';
import { clipRange, clock, exportMedia } from './media.mjs';

let current;
let stylesheet;

export async function openPanel() {
  const source = currentPage();
  if (!source) throw new Error('请先打开 B 站、YouTube 或抖音的单条视频。');
  stylesheet ??= fetch(new URL('panel.css', import.meta.url)).then(async (response) => {
    if (!response.ok) throw new Error('无法读取下载面板样式。');
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(await response.text());
    return sheet;
  }).catch((error) => {
    stylesheet = undefined;
    throw error;
  });
  const sheet = await stylesheet;
  if (current?.host.isConnected && (current.key === source.key || current.busy)) {
    current.host.hidden = false;
    current.focus();
    current.updateQuality();
    return;
  }
  current?.dispose();
  current = mountPanel(source, sheet);
}

function mountPanel(source, sheet) {
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.adoptedStyleSheets = [sheet];
  shadow.innerHTML = `
    <section class="panel" role="dialog" aria-labelledby="heading" tabindex="-1">
      <header class="top">
        <img class="mark" width="34" height="34" alt="">
        <h1 id="heading">保存视频</h1>
        <button class="close" type="button" aria-label="关闭下载面板">×</button>
      </header>
      <div class="content" hidden>
        <section class="source" hidden aria-label="当前视频">
          <img class="poster" width="82" height="52" alt="" hidden>
          <div><h2 class="title"></h2><p class="duration"></p></div>
        </section>
        <form id="bili-export-form" method="dialog" hidden>
          <fieldset class="controls">
            <label class="field">保存内容
              <select name="mode">
                <option value="video">仅画面</option>
                <option value="merge">画面与本地音频合并</option>
                <option value="separate">画面与本地音频分开保存</option>
                <option value="audio">仅导出本地音频</option>
              </select>
            </label>
            <div class="row video-fields">
              <label class="field">分辨率<select name="quality"></select></label>
              <label class="field">视频格式
                <select name="videoFormat"><option>MP4</option><option>MKV</option><option>WebM</option></select>
              </label>
            </div>
            <p class="hint method" hidden></p>
            <fieldset class="range" aria-describedby="time-hint">
              <legend>时间段</legend>
              <div class="row">
                <div class="time">
                  <label for="start">开始</label>
                  <button class="use-time" type="button" data-field="start" aria-label="取播放进度作为开始时间">取播放进度</button>
                  <input id="start" name="start" type="text" value="00:00" autocomplete="off" spellcheck="false">
                </div>
                <div class="time">
                  <label for="end">结束</label>
                  <button class="use-time" type="button" data-field="end" aria-label="取播放进度作为结束时间">取播放进度</button>
                  <input id="end" name="end" type="text" autocomplete="off" spellcheck="false">
                </div>
              </div>
              <p class="hint" id="time-hint">支持秒数或分:秒，留空结束时间可保存到片尾。</p>
            </fieldset>
            <div class="audio-fields" hidden>
              <label class="field">本地音频
                <input name="audio" type="file" accept="audio/*,.m4a,.aac,.flac,.ogg,.opus,.mp4,.mkv">
              </label>
              <p class="hint">本地音频从文件开头使用，与导出片段的开头对齐。</p>
              <label class="field audio-format">音频格式
                <select name="audioFormat"><option>M4A</option><option>WAV</option><option>Ogg</option></select>
              </label>
            </div>
          </fieldset>
        </form>
      </div>
      <footer class="footer">
        <button class="primary" type="submit" form="bili-export-form" hidden>开始保存</button>
        <button class="cancel" type="button" hidden>取消保存</button>
        <progress max="1" hidden aria-label="处理进度"></progress>
        <p class="status" role="status" aria-live="polite">正在读取可用画质…</p>
        <button class="retry" type="button" hidden>重新读取</button>
        <div class="results" hidden aria-label="可保存的文件"></div>
      </footer>
    </section>`;

  const find = (selector) => shadow.querySelector(selector);
  const panel = find('.panel');
  const form = find('form');
  const fields = form.elements;
  const submit = find('.primary');
  const previousFocus = document.activeElement;
  const resultLinks = [];
  const state = { host, key: source.key, busy: false, focus: () => panel.focus(), dispose, updateQuality };
  let video;
  let controller;
  const cancel = find('.cancel');

  find('.mark').src = new URL('icon.png', import.meta.url);
  find('.poster').addEventListener('error', ({ currentTarget }) => { currentTarget.hidden = true; });
  find('.close').addEventListener('click', close);
  panel.addEventListener('click', event => event.stopPropagation());
  panel.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') close();
  });
  fields.mode.addEventListener('change', syncMode);
  fields.quality.addEventListener('change', syncMode);
  find('.range').addEventListener('input', syncMode);
  cancel.addEventListener('click', () => controller?.abort());
  find('.retry').addEventListener('click', initialize);
  for (const button of shadow.querySelectorAll('[data-field]')) {
    button.addEventListener('click', () => {
      if (currentPage()?.key !== source.key) return showStatus('视频已切换，请重新打开下载面板。', true);
      const player = playerFor(source);
      if (!player || player.readyState === 0) {
        showStatus('播放器尚未就绪，可以手动输入时间。');
        return;
      }
      fields[button.dataset.field].value = clock(Math.min(player.currentTime, video.duration), true);
      syncMode();
    });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void save();
  });

  document.documentElement.append(host);
  state.focus();
  void initialize();
  return state;

  function showStatus(message, error = false) {
    const status = find('.status');
    if (status.textContent !== message) status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function close() {
    host.hidden = true;
    if (previousFocus?.isConnected) previousFocus.focus();
  }

  function clearResults() {
    const urls = resultLinks.splice(0).map(({ href }) => href);
    find('.results').replaceChildren();
    find('.results').hidden = true;
    if (urls.length) setTimeout(() => urls.forEach((url) => URL.revokeObjectURL(url)), 12000);
  }

  function dispose() {
    clearResults();
    host.remove();
  }

  function syncMode() {
    const mode = fields.mode.value;
    find('.video-fields').hidden = mode === 'audio';
    find('.audio-fields').hidden = mode === 'video';
    find('.audio-format').hidden = mode !== 'audio' && mode !== 'separate';
    fields.audio.required = mode !== 'video';
    find('.range').hidden = mode === 'audio';
    const hint = find('.method');
    hint.hidden = !source.site || mode === 'audio';
    if (!hint.hidden) {
      const direct = fields.quality.value.startsWith('direct/');
      hint.textContent = direct ? '直接读取视频画面。如果失败，可切换到「播放画质」。' : playbackHint();
      submit.textContent = direct ? '开始保存' : '播放并保存';
    } else {
      submit.textContent = '开始保存';
    }
  }

  function playbackHint() {
    try {
      const range = clipRange(fields.start.value, fields.end.value, video.duration);
      return `播放器将从 ${clock(range.start, true)} 开始，以 1 倍速保存，预计用时 ${clock(Math.ceil(range.end - range.start))}。切到后台会暂停，返回后自动继续。保存时请勿拖动进度或切换视频。`;
    } catch (error) {
      return error.message;
    }
  }

  function updateQuality() {
    if (!source.site || state.busy || !video) return;
    const player = playerFor(source);
    if (player !== video.player || player.currentSrc !== video.src ||
        player.videoWidth !== video.videoWidth || player.videoHeight !== video.videoHeight) {
      void initialize();
    }
  }

  async function initialize() {
    const retry = find('.retry');
    retry.hidden = true;
    form.hidden = true;
    submit.hidden = true;
    find('.content').hidden = true;
    video = undefined;
    showStatus('正在读取可用画质…');
    try {
      video = await loadVideo(source);
      find('.title').textContent = video.title;
      find('.duration').textContent = `${source.site ?? 'B 站'} · ${clock(video.duration)}`;
      find('.source').hidden = false;
      if (typeof video.poster === 'string' && /^https?:\/\//.test(video.poster)) {
        const poster = find('.poster');
        poster.src = video.poster.replace(/^http:/, 'https:');
        poster.hidden = false;
      }
      fields.quality.replaceChildren(...video.qualities.map(({ key, label }) => new Option(label, key)));
      fields.end.placeholder = clock(video.duration);
      form.hidden = false;
      find('.content').hidden = false;
      submit.hidden = false;
      syncMode();
      showStatus('');
    } catch (error) {
      showStatus(error.message, true);
      retry.hidden = false;
    }
  }

  async function save() {
    if (state.busy || !video) return;
    state.busy = true;
    const progress = find('progress');
    const controls = find('.controls');
    let picture;

    try {
      if (currentPage()?.key !== source.key) throw new Error('视频已切换，请重新打开下载面板。');
      const mode = fields.mode.value;
      const range = mode === 'audio' ? clipRange('', '', video.duration) : clipRange(fields.start.value, fields.end.value, video.duration);
      const selectedQuality = fields.quality.value;
      const quality = video.qualities.find(({ key }) => key === selectedQuality);
      const audioFile = fields.audio.files[0];
      clearResults();
      controls.disabled = true;
      submit.disabled = true;
      progress.removeAttribute('value');
      progress.hidden = false;
      if (mode !== 'audio') {
        if (!quality) throw new Error('请重新选择分辨率。');
        showStatus('正在读取画面流…');
        picture = await pictureSource(source, video, quality);
      }
      if (picture?.playback) {
        controller = new AbortController();
        cancel.hidden = false;
        submit.hidden = true;
        showStatus('正在定位选段…');
      } else {
        showStatus('正在准备导出…');
      }
      const files = await exportMedia({
        ...picture, audioFile, mode, range, signal: controller?.signal,
        videoFormat: fields.videoFormat.value.toLowerCase(),
        audioFormat: fields.audioFormat.value.toLowerCase(),
        onProgress(kind, amount, paused) {
          progress.value = amount;
          const status = paused ? '已暂停，返回视频页后自动继续' : '正在处理' + kind;
          showStatus(`${status} · ${Math.floor(amount * 100)}%`);
        },
      });

      const timeLabel = range.full ? '' : ` ${clock(range.start, true)}–${clock(range.end, true)}`;
      const dimensions = mode === 'audio' ? '' : ` ${selectedQuality.split('/')[1]}`;
      const base = `${video.title.slice(0, 100)} [${source.id}]${dimensions}${timeLabel}`.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      for (const { file, kind, extension } of files) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = `${base} ${kind}.${extension}`;
        link.textContent = `保存${kind} · ${extension.toUpperCase()}`;
        resultLinks.push(link);
      }
      find('.results').append(...resultLinks);
      find('.results').hidden = false;
      if (resultLinks.length === 1) resultLinks[0].click();
      showStatus(resultLinks.length === 1 ? '已交给浏览器保存。' : '画面和音频已准备好，可分别保存。');
    } catch (error) {
      if (picture?.videoUrl) {
        showStatus('直接保存失败，请改选「播放画质」再试。', true);
      } else {
        showStatus(error.message, true);
      }
    } finally {
      controller = undefined;
      cancel.hidden = true;
      submit.hidden = false;
      state.busy = false;
      progress.hidden = true;
      controls.disabled = false;
      submit.disabled = false;
    }
  }
}
