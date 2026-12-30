export function parseTime(value) {
  const text = value.trim();
  if (!text) return undefined;
  if (!/^\d+(?::[0-5]?\d){0,2}(?:\.\d{1,3})?$/.test(text)) {
    throw new Error('时间请输入秒数、分:秒或时:分:秒。');
  }
  const seconds = text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  if (!Number.isFinite(seconds)) throw new Error('输入的时间过大。');
  return seconds;
}

export function clipRange(startText, endText, duration) {
  const start = parseTime(startText) ?? 0;
  const end = parseTime(endText) ?? duration;
  if (start >= end || end > duration) throw new Error('请填写有效时间段，结束时间须晚于开始且在视频时长内。');
  return { start, end, full: start === 0 && end === duration };
}

export function clock(seconds, precise = false) {
  const milliseconds = Math.floor(seconds * 1000);
  const whole = Math.floor(milliseconds / 1000);
  const values = [Math.floor(whole / 60) % 60, whole % 60];
  if (whole >= 3600) values.unshift(Math.floor(whole / 3600));
  const formatted = values.map((value) => String(value).padStart(2, '0')).join(':');
  const fraction = milliseconds % 1000;
  return precise && fraction ? `${formatted}.${String(fraction).padStart(3, '0')}` : formatted;
}

export function waitForFrame(player, signal, after) {
  return new Promise((resolve, reject) => {
    let frameId;
    let poll;
    const timeout = setTimeout(() => finish(null, '播放器长时间没有画面，请检查播放状态。'), 20000);
    const abort = () => finish(null, signal.reason);
    const ended = () => finish(player.duration);
    const seeked = () => finish(player.currentTime);
    const failed = () => finish(null, '播放已中断，请重新打开视频。');
    const interrupted = () => finish(null, '播放进度已切换，已停止保存。');
    function finish(time, error) {
      clearTimeout(timeout);
      clearInterval(poll);
      if (frameId !== undefined) player.cancelVideoFrameCallback(frameId);
      player.removeEventListener('seeked', seeked);
      player.removeEventListener('ended', ended);
      player.removeEventListener('error', failed);
      player.removeEventListener('seeking', interrupted);
      player.removeEventListener('emptied', failed);
      signal.removeEventListener('abort', abort);
      if (error) reject(typeof error === 'string' ? new Error(error) : error);
      else resolve(time);
    }
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort);
    player.addEventListener('error', failed);
    player.addEventListener('emptied', failed);
    if (after === undefined) {
      if (!player.seeking) return seeked();
      player.addEventListener('seeked', seeked);
    } else {
      if (player.ended) return ended();
      player.addEventListener('ended', ended);
      player.addEventListener('seeking', interrupted);
      frameId = player.requestVideoFrameCallback((_, frame) => finish(frame.mediaTime));
      // Edge can throttle compositor callbacks even while the video keeps decoding.
      poll = setInterval(() => {
        if (player.readyState < 2 || player.currentTime <= after) return;
        try {
          const frame = new VideoFrame(player);
          const time = frame.timestamp / 1e6;
          frame.close();
          if (time > after) finish(time);
        } catch {
          clearInterval(poll);
        }
      }, 16);
    }
  });
}

export async function writeFrames({ player, check, canControl }, canvas, frames, range, signal, onProgress) {
  const context = canvas.getContext('2d', { alpha: false });
  const { currentTime, paused, playbackRate, loop } = player;
  const length = range.end - range.start;
  let cursor = 0;
  let recording;
  let wake;

  function visibilityChanged() {
    if (recording && !recording.signal.aborted && (document.hidden || signal.aborted)) {
      recording.abort();
      if (canControl()) player.pause();
    }
    if (!document.hidden || signal.aborted) wake?.();
  }

  async function recordVisiblePart(active) {
    if (player.seeking && canControl()) await waitForFrame(player, active);
    check();
    player.loop = false;
    player.playbackRate = 1;
    const position = range.start + cursor;
    if (player.currentTime !== position) {
      player.pause();
      player.currentTime = position;
      await waitForFrame(player, active);
      check();
    }
    context.drawImage(player, 0, 0, canvas.width, canvas.height);
    context.getImageData(0, 0, 1, 1);
    if (player.paused) await player.play();
    while (cursor < length && !active.aborted) {
      const time = await waitForFrame(player, active, range.start + cursor);
      check();
      if (player.seeking || time < range.start + cursor - 0.25) {
        throw new Error('视频或播放进度已切换，已停止保存。');
      }
      const next = player.ended ? length : Math.min(length, time - range.start);
      if (next <= cursor) continue;
      await frames.add(cursor, next - cursor);
      cursor = next;
      if (active.aborted) return;
      onProgress?.('播放画面', cursor / length);
      if (cursor < length) context.drawImage(player, 0, 0, canvas.width, canvas.height);
    }
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  signal.addEventListener('abort', visibilityChanged);
  try {
    while (cursor < length && !signal.aborted) {
      if (document.hidden) {
        onProgress?.('播放画面', cursor / length, true);
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
        continue;
      }
      // Each visible interval starts at the end of the last encoded frame.
      recording = new AbortController();
      onProgress?.('播放画面', cursor / length);
      try {
        await recordVisiblePart(recording.signal);
      } catch (error) {
        if (!recording.signal.aborted || error.name !== 'AbortError') throw error;
      }
    }
    if (signal.aborted) throw new Error('已取消保存。');
    frames.close();
  } catch (error) {
    if (error.name === 'SecurityError') throw new Error('浏览器限制了此视频的画面读取。');
    throw error;
  } finally {
    document.removeEventListener('visibilitychange', visibilityChanged);
    signal.removeEventListener('abort', visibilityChanged);
    if (recording && canControl()) {
      player.pause();
      player.loop = loop;
      player.playbackRate = playbackRate;
      if (player.currentTime !== currentTime) player.currentTime = currentTime;
      if (!paused) player.play().catch(() => {});
    }
  }
}

export async function exportMedia({ videoFile, videoUrl, playback, audioFile, mode, videoFormat, audioFormat, range, onProgress, signal }) {
  const mb = await import('./vendor/mediabunny.mjs');
  const formats = {
    mp4: () => new mb.Mp4OutputFormat(),
    mkv: () => new mb.MkvOutputFormat(),
    webm: () => new mb.WebMOutputFormat(),
    m4a: () => new mb.Mp4OutputFormat(),
    wav: () => new mb.WavOutputFormat(),
    ogg: () => new mb.OggOutputFormat(),
  };
  const inputs = [];
  let clipLength = range.end - range.start;

  try {
    let picture;
    if (playback && mode !== 'audio') {
      picture = { playback, kind: '画面' };
    } else if (mode !== 'audio') {
      if (!videoUrl && !(videoFile instanceof Blob)) throw new Error('没有可处理的画面文件。');
      const source = videoUrl ? new mb.UrlSource(videoUrl, {
        requestInit: { credentials: 'omit' }, getRetryDelay: () => null,
      }) : new mb.BlobSource(videoFile);
      const video = new mb.Input({ source, formats: [mb.MP4, mb.WEBM] });
      inputs.push(video);
      const track = await video.getPrimaryVideoTrack();
      if (!track) throw new Error('画面文件没有视频轨。');
      const duration = await track.computeDuration();
      const end = Math.min(duration, range.end);
      if (range.start >= end) throw new Error('开始时间超出了画面流的实际时长。');
      clipLength = end - range.start;
      const trim = range.start === 0 && end === duration ? undefined : { start: range.start, end };
      picture = { input: video, trim, audio: { discard: true }, kind: '画面' };
    }

    let sound;
    if (mode !== 'video') {
      if (!(audioFile instanceof Blob)) throw new Error('请选择本地音频文件。');
      const formats = [mb.MP4, mb.QTFF, mb.MATROSKA, mb.MP3, mb.OGG, mb.WAVE, mb.FLAC, mb.ADTS];
      const audio = new mb.Input({ source: new mb.BlobSource(audioFile), formats });
      inputs.push(audio);
      const track = await audio.getPrimaryAudioTrack();
      if (!track) throw new Error('本地文件没有可用的音轨。');
      const duration = await track.computeDuration();
      const trim = !range.full || mode !== 'audio' ? { start: 0, end: Math.min(duration, clipLength) } : undefined;
      if (!(duration > 0)) throw new Error('本地音频没有可用的内容。');
      sound = { input: audio, trim: trim?.end === duration ? undefined : trim, video: { discard: true }, kind: '音频' };
    }

    if (mode === 'merge') return [await render(videoFormat, '音视频', [picture, sound])];
    if (mode === 'audio') return [await render(audioFormat, '音频', [sound])];
    const video = await render(videoFormat, '画面', [picture]);
    return mode === 'separate' ? [video, await render(audioFormat, '音频', [sound])] : [video];
  } finally {
    for (const input of inputs) input.dispose();
  }

  async function render(extension, kind, jobs) {
    if (!Object.hasOwn(formats, extension)) throw new Error('不支持所选的保存格式。');
    const format = formats[extension]();
    const target = new mb.BufferTarget();
    const output = new mb.Output({ format, target });
    const composable = jobs.length > 1;
    const conversions = [];
    let writeVideo;

    try {
      for (const { kind: trackKind, ...job } of jobs) {
        if (job.playback) {
          const { width, height } = job.playback.quality;
          const codecs = extension === 'webm' ? ['vp9', 'vp8'] : ['avc', 'vp9'];
          const codec = await mb.getFirstEncodableVideoCodec(codecs, { width, height });
          if (!codec) throw new Error('当前分辨率无法编码，请选择较低分辨率。');
          const canvas = new OffscreenCanvas(width, height);
          const frames = new mb.CanvasSource(canvas, { codec, bitrate: mb.QUALITY_HIGH });
          output.addVideoTrack(frames);
          writeVideo = () => writeFrames(job.playback, canvas, frames, range, signal, onProgress);
          continue;
        }
        const conversion = await mb.Conversion.init({
          ...job,
          output,
          tracks: 'primary',
          composable,
          showWarnings: false,
          copy: job.trim ? { boundaryPolicy: 'shrink', boundaryTolerance: 0 } : undefined,
        });
        conversions.push(conversion);
        if (!conversion.isValid || !conversion.utilizedTracks.length) {
          throw new Error(`当前浏览器无法将${trackKind}处理为 ${extension.toUpperCase()}，请选择其他格式。`);
        }
      }

      const progress = conversions.map(() => 0);
      conversions.forEach((conversion, index) => {
        conversion.onProgress = (value) => {
          progress[index] = value;
          if (!writeVideo) onProgress?.(kind, progress.reduce((total, step) => total + step, 0) / progress.length);
        };
      });
      if (composable || writeVideo) await output.start();
      if (writeVideo) await writeVideo();
      await Promise.all(conversions.map((conversion) => conversion.execute()));
      if (composable || writeVideo) await output.finalize();
      if (!target.buffer?.byteLength) throw new Error('没有生成可保存的媒体文件。');
      return { extension, kind, file: new Blob([target.buffer], { type: format.mimeType }) };
    } catch (error) {
      await Promise.allSettled(conversions.map((conversion) => conversion.cancel()));
      if (composable || writeVideo) await output.cancel().catch(() => {});
      throw error;
    }
  }
}
