'use strict';

const DEFAULT_URL = 'https://api.github.com/repos/prime-anchor/sample-data/contents/sales-info.json?ref=main';
const STORAGE_KEY = 'api-data-sync:v1';
const MAX_BYTES = 1_000_000;
const labels = {
  disconnected: '未接続',
  fetching: '取得処理中',
  verified: '取得・確認済み',
  unverified: '最新性未確認',
  unavailable: '取得不可',
};
const dateTime = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const yen = new Intl.NumberFormat('ja-JP');
const byId = (id) => document.getElementById(id);

let connection = null;
let fetching = false;
let restored = false;
let resetNeeded = false;
let lastAttemptAt = null;
let result = '情報源を接続してください。';

function normalizeSourceUrl(input) {
  try {
    const url = new URL(input.trim());
    if (url.origin !== 'https://api.github.com' || url.username || url.password ||
        url.href.includes('#') || [...url.searchParams.keys()].some((key) => key !== 'ref') ||
        url.searchParams.getAll('ref').length > 1) throw new Error();

    const match = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (!match) throw new Error();
    const [, owner, repo, path] = match;
    const validOwner = /^[a-z\d-]+$/i.test(decodeURIComponent(owner));
    const validRepo = /^[a-z\d_.-]+$/i.test(decodeURIComponent(repo));
    const parts = path.split('/').map(decodeURIComponent);
    const ref = url.searchParams.get('ref') ?? 'main';
    if (!validOwner || !validRepo || !ref.trim() || /[\u0000-\u001f\u007f\ufffd]/.test(ref) ||
        parts.some((part) => !part || part === '.' || part === '..' || /[/\\\u0000-\u001f\u007f]/.test(part)) ||
        !/\.json$/i.test(parts.at(-1))) throw new Error();

    const apiUrl = new URL('/repos/' + decodeURIComponent(owner).toLowerCase() + '/' +
      decodeURIComponent(repo).toLowerCase() + '/contents/' + parts.map(encodeURIComponent).join('/'), url.origin);
    apiUrl.searchParams.set('ref', ref);
    return { url: apiUrl.href, ref };
  } catch {
    throw new Error('公開 JSON ファイルの GitHub Contents API URL を入力してください。');
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function httpsUrl(value, host) {
  if (!nonempty(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      (!host || url.host === host);
  } catch {
    return false;
  }
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseSalesInfo(data) {
  const invalid = () => new Error('営業情報 JSON の必須項目または形式が不正です。');
  if (!isRecord(data) || !isRecord(data.company) || !nonempty(data.company.name) ||
      !httpsUrl(data.company.website) || !nonempty(data.version) ||
      !validDate(data.updated_at) || !Array.isArray(data.services)) throw invalid();

  const ids = new Set();
  const services = data.services.map((service) => {
    if (!isRecord(service)) throw invalid();
    const { id, name, description, price } = service;
    if (!nonempty(id) || !nonempty(name) || !nonempty(description) || ids.has(id) ||
        !Number.isSafeInteger(price) || price < 0) throw invalid();
    ids.add(id);
    return { id, name, description, price };
  });

  return {
    company: { name: data.company.name, website: new URL(data.company.website).href },
    version: data.version,
    sourceUpdatedAt: data.updated_at,
    services,
  };
}

function validSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
}

async function httpError(response) {
  const { status, headers } = response;
  let message = '';
  if (status === 403) {
    const body = await response.text();
    try {
      const payload = JSON.parse(body);
      if (typeof payload?.message === 'string') message = payload.message;
    } catch { }
  }
  const retry = headers.get('retry-after');
  const reset = headers.get('x-ratelimit-reset');
  if (status === 429 || (status === 403 && (retry !== null ||
      headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message)))) {
    let retryAt = NaN;
    if (retry) retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    else if (reset && /^\d+$/.test(reset)) retryAt = Number(reset) * 1000;
    const date = new Date(retryAt);
    const hint = Number.isFinite(date.getTime()) ? ` 再取得の目安は ${dateTime.format(date)} です。` : ' 時間をおいて再取得してください。';
    return new Error(`GitHub API の利用制限に達しました（HTTP ${status}）。${hint}`);
  }
  if ([401, 404, 410].includes(status) ||
      (status === 403 && /resource not accessible|insufficient permissions|requires authentication|permission denied/i.test(message))) {
    return Object.assign(new Error(`情報源を取得できません（HTTP ${status}）。URL とアクセス可能な状態をご確認ください。`), { unavailable: true });
  }
  return new Error(`GitHub API の取得に失敗しました（HTTP ${status}）。`);
}

async function fetchSource(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) throw await httpError(response);
    let file;
    try {
      file = await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('GitHub API の応答が有効な JSON ではありません。');
      throw error;
    }
    if (!isRecord(file) || file.type !== 'file' || file.encoding !== 'base64' ||
        !nonempty(file.content) || !validSha(file.sha) || !httpsUrl(file.html_url, 'github.com')) {
      throw new Error('GitHub API のファイル応答形式が不正です。');
    }

    const encoded = file.content.replace(/[\t\n\f\r ]/g, '');
    if (encoded.length > Math.ceil(MAX_BYTES / 3) * 4) throw new Error('JSON ファイルは 1 MB 未満にしてください。');
    let bytes;
    try {
      bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    } catch {
      throw new Error('ファイルの Base64 データが不正です。');
    }
    if (bytes.length >= MAX_BYTES) throw new Error('JSON ファイルは 1 MB 未満にしてください。');

    let data;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new Error('ファイルを UTF-8 の JSON として読み込めません。');
    }
    return { ...parseSalesInfo(data), revision: file.sha.toLowerCase(), htmlUrl: new URL(file.html_url).href };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('取得がタイムアウトしました（15 秒）。');
    if (error instanceof TypeError) throw new Error('GitHub API に通信できませんでした。接続状況を確認してください。');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function validTimestamp(value) {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return;
    const { provider, source, content, syncState } = JSON.parse(raw);
    if (![provider, source, content, syncState].every(isRecord)) throw new Error();
    const normalized = normalizeSourceUrl(source.url);
    parseSalesInfo({
      company: provider, version: content.version,
      updated_at: content.sourceUpdatedAt, services: content.services,
    });
    if (!nonempty(provider.providerId) || source.providerId !== provider.providerId ||
        source.type !== 'github' || source.url !== normalized.url || source.sourceId !== source.url ||
        source.ref !== normalized.ref || !httpsUrl(source.htmlUrl, 'github.com') ||
        content.sourceId !== source.sourceId || syncState.sourceId !== source.sourceId ||
        !validSha(syncState.revision) ||
        ![syncState.lastFetchedAt, syncState.lastCheckedAt, syncState.lastAttemptAt].every(validTimestamp) ||
        !['verified', 'unverified', 'unavailable'].includes(syncState.status) ||
        (syncState.status === 'verified' ? syncState.lastError !== null : !nonempty(syncState.lastError))) throw new Error();
    connection = { provider, source, content, syncState };
    lastAttemptAt = syncState.lastAttemptAt;
    restored = true;
    result = 'ブラウザに保存された情報と取得状態を復元しました。';
    if (syncState.lastError) result += ' 前回の失敗理由：' + syncState.lastError;
  } catch {
    resetNeeded = true;
    result = '保存データを読み込めません。保存データをリセットし、ブラウザの保存設定を確認してください。';
  }
}

function saveState(state) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function recordFailure(error, previous, attempt) {
  result = error.message;
  if (!previous) return;

  const status = error.unavailable || previous.syncState.status === 'unavailable' ? 'unavailable' : 'unverified';
  connection = {
    ...previous,
    syncState: { ...previous.syncState, lastAttemptAt: attempt, status, lastError: error.message },
  };
  try {
    saveState(connection);
  } catch {
    result += ' 取得状態を保存できませんでした。ブラウザの保存設定を確認し、このページで再取得してください。';
  }
}

async function syncSource(source) {
  if (fetching || resetNeeded) return;
  const previous = connection;
  const attempt = new Date().toISOString();
  lastAttemptAt = attempt;
  fetching = true;
  restored = false;
  result = 'GitHub API から営業情報を取得しています。';
  render();

  try {
    const file = await fetchSource(source.url);
    const checked = new Date().toISOString();
    const unchanged = previous?.syncState.revision === file.revision;
    const providerId = previous?.provider.providerId ?? crypto.randomUUID();
    const next = {
      provider: unchanged ? previous.provider : { providerId, ...file.company },
      source: { sourceId: source.url, providerId, type: 'github', ...source, htmlUrl: file.htmlUrl },
      content: unchanged ? previous.content : {
        sourceId: source.url, version: file.version,
        sourceUpdatedAt: file.sourceUpdatedAt, services: file.services,
      },
      syncState: {
        sourceId: source.url,
        revision: file.revision,
        lastFetchedAt: unchanged ? previous.syncState.lastFetchedAt : checked,
        lastCheckedAt: checked,
        lastAttemptAt: attempt,
        status: 'verified',
        lastError: null,
      },
    };
    try {
      saveState(next);
    } catch {
      throw new Error('営業情報を保存できませんでした。ブラウザの保存設定や空き容量を確認し、再試行してください。');
    }
    connection = next;
    result = unchanged ? '変更はありません。最終確認日時を更新しました。' :
      previous ? '変更を検知し、営業情報を更新しました。' : '情報源に接続し、営業情報を保存しました。';
  } catch (error) {
    recordFailure(error, previous, attempt);
  } finally {
    fetching = false;
    render();
  }
}

function disconnectSource() {
  if (fetching || (!connection && !resetNeeded)) return;
  if (!window.confirm(resetNeeded ? 'このアプリの保存データを削除しますか？' :
    '接続を解除し、このブラウザに保存した営業情報を削除しますか？')) return;
  try {
    localStorage.removeItem(STORAGE_KEY);
    result = resetNeeded ? '保存データをリセットしました。' : '接続を解除し、保存データを削除しました。';
    connection = null;
    resetNeeded = false;
    restored = false;
    lastAttemptAt = null;
    byId('source-url').value = DEFAULT_URL;
  } catch {
    result = '保存データを削除できませんでした。ブラウザの保存設定を確認し、再試行してください。';
  }
  render();
}

function renderLink(id, url, label = url) {
  const target = byId(id);
  target.textContent = '—';
  if (!url) return;
  const link = document.createElement('a');
  link.href = url;
  link.textContent = label;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  target.replaceChildren(link);
}

function render() {
  const state = connection?.syncState;
  const status = fetching ? 'fetching' : state?.status ?? 'disconnected';
  const visible = Boolean(connection && state.status !== 'unavailable');
  byId('status').textContent = labels[status];
  byId('status').dataset.state = status;
  byId('result').textContent = result;
  byId('source-url').disabled = fetching || resetNeeded;
  byId('connect').disabled = fetching || resetNeeded;
  byId('refresh').disabled = fetching || !connection;
  byId('disconnect').disabled = fetching || !connection;
  byId('reset').hidden = !resetNeeded;
  byId('provider').textContent = connection?.provider.name ?? '—';
  renderLink('source-link', connection?.source.htmlUrl, 'GitHub で出典を開く');
  byId('revision').textContent = state?.revision.slice(0, 8) ?? '—';
  byId('revision').title = state?.revision ?? '';
  for (const [id, value] of [
    ['fetched-at', state?.lastFetchedAt],
    ['checked-at', state?.lastCheckedAt],
    ['attempted-at', lastAttemptAt],
  ]) {
    byId(id).textContent = value ? dateTime.format(new Date(value)) : '—';
  }

  let note = '接続すると営業情報を表示します。';
  if (state?.status === 'unavailable') note = '正常に再取得できるまで、営業情報の表示を停止しています。';
  else if (state?.status === 'unverified') note = '最新性を確認できませんでした。保存済みの営業情報を表示しています。';
  else if (visible) note = '最終正常取得時点の保存データです。手動で再取得して変更を確認できます。';
  else if (fetching) note = '営業情報を取得しています。';
  if (restored && state?.status !== 'verified' && visible) note += ' ページの再読込時は保存データを復元します。';
  byId('visibility-note').textContent = note;
  byId('sales').hidden = !visible;

  const list = byId('services');
  list.replaceChildren();
  byId('company').textContent = visible ? connection.provider.name : '—';
  renderLink('website', visible ? connection.provider.website : null);
  byId('version').textContent = visible ? connection.content.version : '—';
  byId('updated-at').textContent = visible ? connection.content.sourceUpdatedAt : '—';
  if (!visible) return;

  const { services } = connection.content;
  byId('empty-services').hidden = services.length > 0;
  for (const service of services) {
    const item = document.createElement('li');
    const name = document.createElement('strong');
    const description = document.createElement('p');
    const price = document.createElement('p');
    name.textContent = service.name;
    description.textContent = service.description;
    price.className = 'price';
    price.textContent = '参考価格 ' + yen.format(service.price) + ' 円';
    item.append(name, description, price);
    list.append(item);
  }
}

byId('connection').addEventListener('submit', (event) => {
  event.preventDefault();
  if (fetching || resetNeeded) return;
  try {
    const source = normalizeSourceUrl(byId('source-url').value);
    if (!connection) {
      byId('source-url').value = source.url;
      void syncSource(source);
      return;
    }
    result = connection.source.sourceId === source.url ?
      'この情報源は接続済みです。内容の確認には「再取得」を使ってください。' :
      '別の情報源に接続するには、現在の接続を解除してください。';
  } catch (error) {
    result = error.message;
  }
  render();
});

byId('refresh').addEventListener('click', () => {
  if (connection && !fetching) {
    const { url, ref } = connection.source;
    byId('source-url').value = url;
    void syncSource({ url, ref });
  }
});
byId('disconnect').addEventListener('click', disconnectSource);
byId('reset').addEventListener('click', disconnectSource);

loadState();
byId('source-url').value = connection?.source.url ?? DEFAULT_URL;
render();
