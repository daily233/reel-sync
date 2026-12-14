const MIRRORS = ['https://ghfast.top', 'https://gh-proxy.com'];
const PUBLIC_REPO = 'daily233/reel-sync';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;

function updateRepo(config) {
  const repo = config?.githubRepo;
  return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) && repo.toLowerCase() !== PUBLIC_REPO + '-releases' ? repo : PUBLIC_REPO;
}

function sources(url, allowMirrors) {
  return [...(allowMirrors ? MIRRORS : []).map(origin => `${origin}/${url}`), String(url)];
}

function installerUrl(raw, repo, asset, tag) {
  try {
    let url = new URL(raw);
    if (MIRRORS.includes(url.origin)) url = new URL(url.pathname.slice(1) + url.search);
    const parts = url.pathname.split('/').map(decodeURIComponent);
    if (url.origin === 'https://github.com' && !url.username && !url.password && !url.search && !url.hash &&
        parts.length === 7 && `${parts[1]}/${parts[2]}`.toLowerCase() === repo.toLowerCase() &&
        parts[3] === 'releases' && parts[4] === 'download' && /^v?[0-9][\w.+-]*$/i.test(parts[5]) &&
        (!tag || parts[5] === tag) && parts[6] === asset && /^[\w. -]*setup[\w. -]*\.exe$/i.test(asset)) return url.href;
  } catch {}
  return null;
}

function compareVersions(a, b) {
  const pattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i;
  const left = pattern.exec(a), right = pattern.exec(b);
  if (!left || !right) return 0;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff) return diff;
  }
  if (!left[4] || !right[4]) return Number(!left[4]) - Number(!right[4]);
  const x = left[4].split('.'), y = right[4].split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (nx && ny) return Number(x[i]) - Number(y[i]);
    if (nx !== ny) return nx ? -1 : 1;
    return x[i] > y[i] ? 1 : -1;
  }
  return x.length - y.length;
}

async function checkUpdate(config, requestedVersion, appVersion) {
  const repo = updateRepo(config);
  const currentVersion = typeof requestedVersion === 'string' && VERSION.test(requestedVersion) ? requestedVersion : appVersion;
  const api = `https://api.github.com/repos/${repo}/releases?per_page=1`;
  const failures = [];
  // Private repository credentials go only to GitHub.
  for (const source of sources(api, !config?.githubToken && repo === PUBLIC_REPO)) {
    const host = new URL(source).hostname;
    try {
      const headers = { 'User-Agent': 'ReelSync-App', Accept: 'application/vnd.github+json' };
      if (config?.githubToken) headers.Authorization = `Bearer ${config.githubToken}`;
      const response = await fetch(source, { headers, redirect: 'error', signal: AbortSignal.timeout(4500) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
      const list = await response.json();
      const latest = Array.isArray(list) && list[0];
      const latestVersion = typeof latest?.tag_name === 'string' ? latest.tag_name.replace(/^v/i, '') : '';
      if (!VERSION.test(latestVersion)) throw new Error('响应没有有效版本号');
      const assets = Array.isArray(latest.assets) ? latest.assets : [];
      const asset = assets.find(item => item && installerUrl(item.browser_download_url, repo, item.name, latest.tag_name));
      if (!asset && host !== 'api.github.com') throw new Error('镜像响应缺少安装包');
      return {
        ok: true, currentVersion, latestVersion, hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
        assetName: asset?.name || '', downloadUrl: asset ? installerUrl(asset.browser_download_url, repo, asset.name, latest.tag_name) : '',
        digest: typeof asset?.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(asset.digest) ? asset.digest.toLowerCase() : ''
      };
    } catch (err) {
      failures.push(`${host}：${err.name === 'TimeoutError' ? '超时' : err.message}`);
    }
  }
  return { ok: false, error: true, currentVersion, hasUpdate: false, message: failures.join('；') };
}

async function fetchInstaller(source, signal) {
  let url = new URL(source);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetch(url, { headers: { 'User-Agent': 'ReelSync-App' }, redirect: 'manual', signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('安装包重定向缺少地址');
    const next = new URL(location, url);
    const githubAsset = ['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'].includes(next.origin);
    if (next.username || next.password || !(next.origin === url.origin || githubAsset ||
        (MIRRORS.includes(url.origin) && next.href === source.slice(url.origin.length + 1)))) {
      throw new Error('安装包重定向来源不在白名单');
    }
    url = next;
  }
  throw new Error('安装包重定向次数过多');
}

module.exports = { checkUpdate, fetchInstaller, installerUrl, sources, updateRepo };
