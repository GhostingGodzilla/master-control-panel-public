'use strict';
window.PanelVoice = {
  attach(input, onBusy) {
    const make = (tag, text, props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
    const box = make('div', '', { className: 'voice-input' });
    const start = make('button', 'Record voice', { type: 'button', className: 'btn quiet', disabled: true });
    const cancel = make('button', 'Cancel recording', { type: 'button', className: 'btn quiet', hidden: true });
    const status = make('p', 'Local voice input: record, stop, then review your message before sending.', { className: 'hint' });
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const recovery = make('textarea', '', { rows: 4, readOnly: true, hidden: true });
    recovery.setAttribute('aria-label', 'Voice transcription');
    box.append(start, cancel, status, recovery);

    const supported = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.AudioContext && window.OfflineAudioContext);
    const originalReadOnly = input.readOnly;
    let ready = false, disposed = false, chatBusy = false, session = null, announcedBusy = false;
    const current = item => !disposed && session === item && !item.cancelled;
    function render() {
      if (disposed) return;
      const voiceBusy = Boolean(session);
      input.readOnly = originalReadOnly || chatBusy || voiceBusy;
      start.textContent = session?.phase === 'recording' ? 'Stop and insert' : 'Record voice';
      start.disabled = Boolean(session) ? session.phase !== 'recording' : chatBusy || !supported || !ready;
      cancel.hidden = !session || !['acquiring', 'recording', 'finishing'].includes(session.phase);
      if (voiceBusy !== announcedBusy) { announcedBusy = voiceBusy; onBusy(voiceBusy); }
    }
    function closeMic(item) {
      clearTimeout(item.limit);
      item.stream?.getTracks().forEach(track => track.stop()); item.stream = null;
    }
    function stopRecorder(item) {
      if (item.recorder?.state === 'recording') item.recorder.stop();
      closeMic(item);
    }
    function release(item) {
      closeMic(item); item.chunks = [];
      if (session === item) { session = null; render(); }
    }
    async function wav(blob) {
      const context = new AudioContext(); let audio;
      try { audio = await context.decodeAudioData(await blob.arrayBuffer()); } finally { await context.close(); }
      if (audio.duration > 61) throw Error('Recordings are limited to 60 seconds.');
      const length = Math.max(1, Math.min(16000 * 60, Math.ceil(audio.duration * 16000)));
      const offline = new OfflineAudioContext(1, length, 16000), source = offline.createBufferSource();
      source.buffer = audio; source.connect(offline.destination); source.start();
      const pcm = (await offline.startRendering()).getChannelData(0);
      const bytes = new Uint8Array(44 + pcm.length * 2), view = new DataView(bytes.buffer);
      const text = (offset, value) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); };
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      text(36, 'data'); view.setUint32(40, bytes.length - 44, true);
      for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, pcm[i])) * (pcm[i] < 0 ? 32768 : 32767)), true);
      let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(binary);
    }
    async function finish(item) {
      closeMic(item);
      if (!current(item)) { item.chunks = []; return; }
      item.phase = 'transcribing'; item.controller = new AbortController(); render();
      status.textContent = 'Transcribing locally on this PC...';
      try {
        const audio = await wav(new Blob(item.chunks, { type: item.recorder.mimeType })); item.chunks = [];
        // Navigation can happen while audio is decoded. Never upload a discarded recording.
        if (!current(item)) return;
        const response = await fetch('/api/ai/transcribe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio }), signal: item.controller.signal
        });
        const data = await response.json(); if (!response.ok) throw Error(data.error);
        if (!current(item)) return;
        const before = input.value.slice(0, input.selectionStart), after = input.value.slice(input.selectionEnd);
        const prefix = before && !/\s$/.test(before) ? ' ' : '', suffix = after && !/^\s/.test(after) ? ' ' : '';
        const addition = prefix + data.text + suffix;
        if (input.maxLength >= 0 && before.length + addition.length + after.length > input.maxLength) {
          recovery.hidden = false; recovery.value = data.text;
          status.textContent = 'Your message is full. The transcription is below so you can copy it.';
        } else {
          input.value = before + addition + after; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
          input.setSelectionRange(before.length + addition.length, before.length + addition.length);
          status.textContent = 'Voice text inserted. Review it, then choose Ask local AI when ready.';
        }
      } catch (error) { if (current(item)) status.textContent = error.message || 'Transcription failed.'; }
      finally { release(item); }
    }
    function stopAndInsert(item) {
      if (!current(item) || item.phase !== 'recording') return;
      item.phase = 'finishing'; render(); status.textContent = 'Finishing recording...';
      try { stopRecorder(item); }
      catch (error) { item.cancelled = true; release(item); status.textContent = `Could not finish recording: ${error.message}`; }
    }
    start.onclick = async () => {
      if (disposed || chatBusy) return;
      if (session) { stopAndInsert(session); return; }
      if (!supported || !ready) return;
      const item = { phase: 'acquiring', chunks: [], cancelled: false }; session = item;
      recovery.hidden = true; status.textContent = 'Waiting for microphone access...'; render();
      try {
        item.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
        if (!current(item)) { closeMic(item); return; }
        item.recorder = new MediaRecorder(item.stream);
        item.recorder.ondataavailable = event => { if (current(item) && event.data.size) item.chunks.push(event.data); };
        item.recorder.onstop = () => finish(item);
        item.recorder.onerror = () => {
          if (!current(item)) return;
          item.cancelled = true; stopRecorder(item); release(item); status.textContent = 'Microphone recording failed. Try again.';
        };
        item.recorder.start(1000); item.phase = 'recording'; render();
        status.textContent = 'Recording. Stops automatically after 60 seconds. Audio stays on this PC.';
        item.limit = setTimeout(() => stopAndInsert(item), 60000);
      } catch (error) {
        if (!current(item)) { closeMic(item); return; }
        item.cancelled = true; release(item);
        status.textContent = error.name === 'NotAllowedError' ? 'Microphone access was denied. Allow microphone access for this panel in your browser, then try again.'
          : error.name === 'NotFoundError' ? 'No microphone found. Connect one and try again.' : `Could not record: ${error.message}`;
      }
    };
    cancel.onclick = () => {
      if (!session || disposed) return;
      const item = session; item.cancelled = true; item.controller?.abort(); stopRecorder(item); release(item);
      status.textContent = 'Recording discarded. Your message was not changed.';
    };
    if (!supported) status.textContent = 'Voice recording requires a supported browser such as Chrome or Edge on this PC.';
    else fetch('/api/ai/speech-status').then(response => response.json()).then(data => {
      if (disposed) return;
      ready = Boolean(data.ready); if (!ready) status.textContent = data.error; render();
    }).catch(() => { if (!disposed) status.textContent = 'Could not check the local speech service. Refresh and try again.'; });
    return {
      element: box,
      setChatBusy(value) { chatBusy = Boolean(value); render(); },
      dispose() {
        disposed = true;
        if (session) { const item = session; item.cancelled = true; item.controller?.abort(); stopRecorder(item); item.chunks = []; session = null; }
        input.readOnly = originalReadOnly || chatBusy;
        start.disabled = true; cancel.hidden = true;
      }
    };
  }
};
