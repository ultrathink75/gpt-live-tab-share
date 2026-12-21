// 音量計測と録画で同じ入力を使う。元のトラックの停止は通話側が担当する。
export function createSessionAudio() {
  const inputs = new Map();
  let mix;

  function replace(context, kind, stream) {
    const previous = inputs.get(kind);
    if (previous?.stream === stream) return previous?.analyser;
    previous?.source.disconnect();
    inputs.delete(kind);
    if (!stream?.getAudioTracks().length) return;
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    if (mix) source.connect(mix);
    inputs.set(kind, { stream, source, analyser });
    return analyser;
  }

  function recordingTracks(context) {
    if (!mix) {
      mix = context.createMediaStreamDestination();
      for (const { source } of inputs.values()) source.connect(mix);
    }
    return mix.stream.getAudioTracks();
  }

  function disconnect() {
    for (const { source } of inputs.values()) source.disconnect();
    inputs.clear();
    if (mix) {
      for (const track of mix.stream.getAudioTracks()) track.stop();
      mix = undefined;
    }
  }

  return { replace, recordingTracks, disconnect };
}
