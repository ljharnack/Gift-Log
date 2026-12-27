// Everything the page needs from outside itself: saved data, photos, Claude, speech and downloads.
// backend(name) resolves to that service, or null when it is not available here.

async function call(method, url, body, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...options,
    });
  } catch (e) {
    throw { code: e.name === 'AbortError' ? 'cancelled' : 'unavailable' };
  }
  const value = await res.json().catch(() => ({}));
  if (!res.ok) throw { code: value.code || 'unavailable' };
  return value;
}

function connectData() {
  const watchers = [];
  const refresh = async (watcher) => {
    const turn = ++watcher.turn;
    try {
      const rows = await call('GET', `/api/${watcher.collection}`);
      // A slower, older answer must not replace a newer one.
      if (turn === watcher.turn) watcher.next(rows);
    } catch {
      // The event stream reconnects by itself and refreshes everything then.
    }
  };
  const changed = (collection) =>
    Promise.all(watchers.filter((w) => w.collection === collection).map(refresh));

  const events = new EventSource('/api/events');
  events.onopen = () => watchers.forEach(refresh);
  events.onmessage = (e) => changed(e.data);

  const watch = (collection, next) => {
    const watcher = { collection, next, turn: 0 };
    watchers.push(watcher);
    refresh(watcher);
  };
  const snapshot = (row) => ({ id: row?.id, exists: Boolean(row), data: () => row?.data });
  const metadata = { fromCache: false };

  return {
    collection: (name) => ({
      onSnapshot: (next) => watch(name, (rows) => next({ docs: rows.map(snapshot), metadata })),
    }),
    doc: (path) => {
      const [collection, id] = path.split('/');
      const send = async (method, body) => {
        await call(method, `/api/${collection}/${id}`, body);
        await changed(collection);
      };
      return {
        set: (data) => send('PUT', data),
        update: (data) => send('PATCH', data),
        delete: () => send('DELETE'),
        onSnapshot: (next) =>
          watch(collection, (rows) =>
            next({ ...snapshot(rows.find((r) => r.id === id)), metadata }),
          ),
      };
    },
  };
}

const photos = {
  upload: (blob) =>
    call('POST', '/api/photos', undefined, {
      headers: { 'content-type': 'image/jpeg' },
      body: blob,
    }),
  delete: (id) => call('DELETE', `/api/photos/${id}`),
};

const toBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject({ code: 'image_rejected' });
    reader.readAsDataURL(blob);
  });

async function connectClaude() {
  const { ai } = await call('GET', '/api/config');
  if (!ai) return null;
  const ask = async (prompt, { images = [], signal, onText } = {}) => {
    const body = JSON.stringify({ prompt, images: await Promise.all(images.map(toBase64)) });
    const headers = { 'content-type': 'application/json' };
    const { text } = await call('POST', '/api/ask', undefined, { headers, body, signal });
    onText?.({ text });
    return { text };
  };
  ask.json = async (prompt, options) => {
    const { text } = await ask(prompt, options);
    try {
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch {
      throw { code: 'invalid_json' };
    }
  };
  ask.limits = async () => ({ images: true });
  return ask;
}

function connectSpeech() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return null;
  const recognition = new Recognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language || 'en-US';
  let onState = () => {};
  let onPartial = () => {};
  let onFinal = () => {};
  let failed = () => {};
  recognition.onstart = () => onState({ state: 'listening' });
  recognition.onend = () => onState({ state: 'idle' });
  recognition.onerror = (e) =>
    failed({ code: e.error === 'not-allowed' ? 'not_granted' : e.error });
  recognition.onresult = (e) => {
    let partial = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const { transcript } = e.results[i][0];
      if (e.results[i].isFinal) onFinal({ text: transcript });
      else partial += transcript;
    }
    if (partial) onPartial({ text: partial });
  };
  return {
    start: () =>
      new Promise((resolve, reject) => {
        failed = reject;
        recognition.addEventListener('start', resolve, { once: true });
        recognition.start();
      }),
    stop: async () => recognition.stop(),
    onState: (f) => (onState = f),
    onPartial: (f) => (onPartial = f),
    onFinal: (f) => (onFinal = f),
  };
}

const downloads = {
  save: async ({ filename, data }) => {
    const url = URL.createObjectURL(new Blob([data], { type: 'text/csv;charset=utf-8' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: filename });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  },
};

export async function backend(name) {
  if (name === 'db') return connectData();
  if (name === 'assets') return photos;
  if (name === 'sample') return connectClaude();
  if (name === 'dictation') return connectSpeech();
  if (name === 'downloads') return downloads;
  return null;
}
