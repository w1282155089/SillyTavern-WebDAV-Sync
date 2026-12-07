// 云端同步 — 独立扩展（third-party/webdav-sync）
// 把酒馆数据双向同步到 WebDAV 网盘（坚果云 / Nextcloud / OpenList 等）或 GitHub 仓库。
// 备份渠道在设置里选：WebDAV 或 GitHub，两种渠道都是逐文件同步、三模式共用同一套逻辑。
// 默认逐文件同步，三种模式：
//   push  本地上传覆盖云端（备份）：只往网盘传，不动本地
//   pull  云端覆盖本地（恢复）：从网盘下载，同名文件直接覆盖本地
//   merge 拉取云端合并到本地：只把网盘上有、本地没有的补回来，本地已有的不动
// 删除同步（v1.4.0 起）：本地删了文件，上传时云端也删；云端删了文件，拉取时本地也删（只针对曾经同步过的文件；合并模式下不删）。
// 另外有个整包备份：调酒馆自带的 POST /api/users/backup，服务端把全部数据
// 打成 zip，扩展直接把 zip 传到网盘（默认不含 secrets.json）。
// 远程目录结构与酒馆服务端目录树一致：data/<账号>/characters、chats、worlds…
// （浏览器扩展只能通过接口取到当前账号自己的数据，config.yaml、README.md、
// data/_cache 等服务端文件和 default-user/（别的账号）同步不了，不在清单里。）
// 账号密码只存在酒馆 extension_settings 里；同步 settings.json 时，本扩展
// 自己的密码字段会先去掉再上传，恢复时用本地的补回去。
import {
    getRequestHeaders,
    saveSettingsDebounced,
} from '../../../../script.js';
import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
} from '../../../extensions.js';
import { getCurrentUserHandle } from '../../../user.js';

const MODULE_NAME = 'webdav-sync'; // 设置存 extension_settings 用的键，与文件夹名无关

/**
 * 从当前模块 URL 推导扩展在 extensions/ 下的相对目录
 * （如 third-party/SillyTavern-WebDAV-Sync），不写死文件夹名：
 * 远程导入时文件夹名取自仓库地址，与本地的 webdav-sync 不同，
 * 写死就会 404 导致 Error rendering template（2026-11-28 踩过两次）。
 */
function getExtensionPath() {
    const parts = new URL(import.meta.url).pathname.split('/').filter(Boolean);
    const idx = parts.indexOf('extensions');
    return parts.slice(idx + 1, -1).join('/');
}

const DEFAULT_REMOTE_DIR = 'SillyTavern-WebDAV-Sync';
const DEFAULT_GITHUB_DIR = 'SillyTavern-Backup';
const PRESET_API_IDS = ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui', 'openai', 'instruct', 'context', 'sysprompt', 'reasoning'];
// 预设在磁盘上的文件夹名（与接口的 apiId 不一样）：
// openai → OpenAI Settings，kobold/koboldhorde 共用 KoboldAI Settings，
// novel → NovelAI Settings，textgenerationwebui → TextGen Settings，
// instruct/context/sysprompt/reasoning 与 apiId 同名。
const PRESET_DIRS = {
    kobold: 'KoboldAI Settings',
    koboldhorde: 'KoboldAI Settings',
    novel: 'NovelAI Settings',
    textgenerationwebui: 'TextGen Settings',
    openai: 'OpenAI Settings',
    instruct: 'instruct',
    context: 'context',
    sysprompt: 'sysprompt',
    reasoning: 'reasoning',
};

/** 远程路径前缀：data/<账号>，默认用当前登录账号；设置里填了「远端账号」就用填的。 */
function userDataPrefix() {
    const account = (getSettings().remoteAccount || '').trim() || getCurrentUserHandle();
    return `data/${account}`;
}
const CONCURRENCY = 4; // 同时传几个文件
const SYNC_MODES = {
    push: '本地上传覆盖云端',
    pull: '云端覆盖本地',
    merge: '拉取云端合并到本地',
};

const defaultSettings = {
    serverUrl: '',
    username: '',
    password: '',
    remoteDir: '', // 留空 = DEFAULT_REMOTE_DIR
    mode: 'push',
    pushMerge: false, // 上传时只传云端没有的（合并，不覆盖云端已有文件）
    pullMerge: false,
    syncDeletes: true, // 同步删除：本地删了文件，上传时云端也删；云端删了文件，拉取时本地也删（只针对曾经同步过的文件；合并模式下不删）
    channel: 'webdav', // 备份渠道：webdav 或 github
    githubRepo: '', // 默认留空，用户自己填（形如 owner/repo）
    githubBranch: 'main',
    githubToken: '', // 个人访问令牌（PAT），只存本地设置里
    githubDir: '', // 留空 = DEFAULT_GITHUB_DIR
    remoteAccount: '', // 远端账号：留空 = 当前登录账号；填了就用填的账号拼远端目录 data/<账号>/…
    githubManifest: {}, // GitHub 渠道的上次同步记录，与 WebDAV 的 manifest 分开记
    scope: {
        chats: true,
        characters: true,
        presets: true,
        settings: true,
        lorebooks: true,
        backgrounds: true,
        avatars: true,
        groups: true,
    },
    autoSync: false,
    autoInterval: 360, // 分钟
    includeSecretsZip: false,
    manifest: {}, // remotePath -> {fp, size, mtime}：上次同步完的样子，用于判断哪边变了
    lastSyncAt: '',
    lastSummary: '',
};

let isSyncing = false;
let isZipping = false;
let autoSyncTimer = null;

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = {};
    }
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = value;
        }
    }
    const settings = extension_settings[MODULE_NAME];
    if (!settings.scope) {
        settings.scope = { ...defaultSettings.scope };
    }
    for (const [key, value] of Object.entries(defaultSettings.scope)) {
        if (settings.scope[key] === undefined) {
            settings.scope[key] = value;
        }
    }
    if (!settings.manifest || typeof settings.manifest !== 'object') {
        settings.manifest = {};
    }
    if (!settings.githubManifest || typeof settings.githubManifest !== 'object') {
        settings.githubManifest = {};
    }
    return settings;
}

function getRemoteDir() {
    const dir = String(getSettings().remoteDir || '').trim().replace(/^\/+|\/+$/g, '');
    return dir || DEFAULT_REMOTE_DIR;
}

function getChannel() {
    return getSettings().channel === 'github' ? 'github' : 'webdav';
}

function getGithubDir() {
    const dir = String(getSettings().githubDir || '').trim().replace(/^\/+|\/+$/g, '');
    return dir || DEFAULT_GITHUB_DIR;
}

/** 简单内容 hash（cyrb53），只用于判断文件变没变，不是安全用途。 */
function hashString(str) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
}

/** Unicode 安全的 base64（密码里可能有中文）。 */
function base64Unicode(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    for (const b of bytes) {
        binary += String.fromCharCode(b);
    }
    return btoa(binary);
}

/** 每段单独 encodeURIComponent 再拼（中文文件名、空格都要编码）。 */
function encodePath(path) {
    return String(path).split('/').filter((s) => s !== '').map(encodeURIComponent).join('/');
}

function stripJsonlExt(name) {
    return String(name || '').replace(/\.jsonl$/i, '');
}

function stripJsonExt(name) {
    return String(name || '').replace(/\.json$/i, '');
}

function stripPngExt(name) {
    return String(name || '').replace(/\.png$/i, '');
}

/** luker 2.9.0 的资源接口把结果包在 {resource, value} 信封里，老版本直接返回本体；两种都兼容。 */
function unwrapResource(resp) {
    if (resp && typeof resp === 'object' && typeof resp.resource === 'string' && 'value' in resp) {
        return resp.value;
    }
    return resp;
}

function setStatus(text) {
    const el = document.querySelector('#webdav_status');
    if (el) {
        el.textContent = text;
    }
    getSettings().lastSummary = text;
    saveSettingsDebounced();
}

// ---- WebDAV 客户端 ----
// 标准方法：MKCOL 建目录、PROPFIND 列清单、PUT 上传、GET 下载。
// 只用 Basic 认证；地址、账号、密码都在扩展设置里填。

function getDavConfig() {
    const settings = getSettings();
    const serverUrl = String(settings.serverUrl || '').trim().replace(/\/+$/, '');
    if (!serverUrl) {
        throw new Error('先在扩展设置里填 WebDAV 地址。');
    }
    if (!settings.username) {
        throw new Error('先在扩展设置里填 WebDAV 用户名。');
    }
    if (!settings.password) {
        throw new Error('先在扩展设置里填 WebDAV 密码。');
    }
    return { serverUrl, username: settings.username, password: settings.password };
}

function davHeaders(config, extra = {}) {
    return {
        'Authorization': 'Basic ' + base64Unicode(`${config.username}:${config.password}`),
        ...extra,
    };
}

/** 拼 WebDAV 地址：serverUrl + 相对路径（每段已编码）。 */
function davUrl(config, relPath) {
    const encoded = encodePath(relPath);
    return encoded ? `${config.serverUrl}/${encoded}` : config.serverUrl;
}

async function davFetch(config, relPath, { method, body, headers = {}, depth, timeoutMs } = {}) {
    const allHeaders = davHeaders(config, headers);
    if (depth !== undefined) {
        allHeaders['Depth'] = String(depth);
    }
    // 默认 30 秒超时：没超时的 fetch 一旦挂住就永远没反应，测试按钮会一直灰着、
    // 状态栏也没有任何提示（2026-12-02 用户报“点测试连接，一直没反应”）。
    // PUT 传大文件（整包 zip 可能上百 MB）不受这个限，调用方传 timeoutMs: 0 关掉。
    if (timeoutMs === undefined) {
        timeoutMs = method === 'PUT' ? 0 : 30000;
    }
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    let response;
    try {
        response = await fetch(davUrl(config, relPath), { method, body, headers: allHeaders, signal });
    } catch (err) {
        if (err?.name === 'TimeoutError') {
            throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）。服务器或中间链路太慢，先检查地址对不对，稍后再试。`);
        }
        // fetch 本身抛错：浏览器直接拦了请求。最常见是跨域（WebDAV 服务器没回 CORS 头，
        // 如坚果云），也可能是地址错、网络不通，或大文件被中间层（Cloudflare 隧道单请求约 100MB）掐断。
        throw new Error(`连不上 WebDAV 服务器（${err?.message || '网络错误'}）。先检查地址对不对；如果地址没错，可能是跨域被拦（比如坚果云不支持浏览器跨域访问，需要在服务端开 CORS 或走中转服务），也可能是文件太大被中间层拦截。`);
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status === 413) {
            const err413 = new Error(`WebDAV ${method} ${relPath || '/'} 失败：413（文件太大，超过服务器或中间层的单次上传上限；经 Cloudflare 隧道约 100MB）`);
            err413.status = response.status;
            throw err413;
        }
        const err = new Error(`WebDAV ${method} ${relPath || '/'} 失败：${response.status} ${text.slice(0, 200) || response.statusText}`);
        err.status = response.status;
        throw err;
    }
    return response;
}

/** 解析 PROPFIND 的 XML，返回 [{href, isCollection, lastModified, size, etag}]。 */
function parsePropfindXml(xmlText, config) {
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    const responses = doc.getElementsByTagNameNS('DAV:', 'response');
    const list = responses.length ? [...responses] : [...doc.getElementsByTagName('response')];
    const out = [];
    for (const resp of list) {
        const textOf = (tag) => {
            const els = resp.getElementsByTagNameNS('DAV:', tag);
            const el = els.length ? els[0] : resp.getElementsByTagName(tag)[0];
            return el ? el.textContent : '';
        };
        const rawHref = textOf('href');
        let href = rawHref;
        try {
            href = decodeURIComponent(rawHref);
        } catch { /* 保持原值 */ }
        // href 是绝对路径（含 serverUrl 的 path 部分）：去掉前缀，只留相对路径
        let rel = href;
        try {
            const url = new URL(href, config.serverUrl);
            const base = new URL(config.serverUrl);
            rel = url.pathname.startsWith(base.pathname) ? url.pathname.slice(base.pathname.length) : url.pathname;
        } catch { /* 保持原值 */ }
        rel = decodeURIComponent(rel).replace(/^\/+|\/+$/g, '');
        const resourcetype = resp.getElementsByTagNameNS('DAV:', 'resourcetype')[0]
            || resp.getElementsByTagName('resourcetype')[0];
        const isCollection = !!resourcetype && resourcetype.getElementsByTagNameNS('DAV:', 'collection').length > 0
            || !!resourcetype && resourcetype.getElementsByTagName('collection').length > 0;
        out.push({
            href: rel,
            isCollection,
            lastModified: textOf('getlastmodified'),
            size: Number(textOf('getcontentlength') || 0),
            etag: textOf('getetag'),
        });
    }
    return out;
}

/** PROPFIND 一个目录（Depth 1），返回直接子项（不含自身）。5xx 或网络错误重试一次再报。 */
async function propfindDir(config, relPath) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const response = await davFetch(config, relPath, { method: 'PROPFIND', depth: 1, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><getlastmodified/><getcontentlength/><getetag/></prop></propfind>' });
            const entries = parsePropfindXml(await response.text(), config);
            const self = relPath.replace(/^\/+|\/+$/g, '');
            return entries.filter((e) => e.href !== self);
        } catch (err) {
            lastErr = err;
            if (err.status && err.status < 500) {
                throw err; // 4xx（不存在、没权限）重试也没用，直接报
            }
        }
    }
    throw lastErr;
}

/** 递归列出 basePath 下所有文件：{files: {relPath -> {lastModified, size, etag}}, warnings: []}。
 *  某个子目录的 PROPFIND 失败（比如 InfiniCLOUD 对 avatars 回 500）只记一条警告、跳过该目录，
 *  不让整个同步死掉；push 模式下该目录的文件会被当作“云端没有”重新上传，自愈。 */
async function listRemoteRecursive(config, basePath) {
    const files = {};
    const warnings = [];
    let baseMissing = false;
    const walk = async (dir) => {
        let entries;
        try {
            entries = await propfindDir(config, dir);
        } catch (err) {
            if (dir === basePath && err?.status === 404) {
                baseMissing = true; // 根目录本身不存在：后面 push 全是 409，不如直接停掉报清楚
            }
            warnings.push(`${dir}：远程清单读取失败：${err?.message || err}`);
            return;
        }
        for (const entry of entries) {
            const rel = entry.href.startsWith(basePath) ? entry.href.slice(basePath.length).replace(/^\/+/, '') : entry.href;
            if (entry.isCollection) {
                await walk(entry.href);
            } else if (rel) {
                files[rel] = { lastModified: entry.lastModified, size: entry.size, etag: entry.etag };
            }
        }
    };
    await walk(basePath);
    return { files, warnings, baseMissing };
}

/** PROPFIND Depth 0 查一个路径是不是真实存在的目录（MKCOL 回 405 不可全信：
 *  有的服务端（实测 2026-12-02：根目录根本不存在，MKCOL 却不报错，后续全是 409）
 *  对建不出来的目录也回 405，照单全收就会一路 409 失败几百个）。 */
async function remoteDirExists(config, relPath) {
    try {
        const response = await davFetch(config, relPath, { method: 'PROPFIND', depth: 0, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>' });
        const entries = parsePropfindXml(await response.text(), config);
        return entries.some((e) => e.isCollection);
    } catch {
        return false;
    }
}

/** 逐级 MKCOL 建目录；405（已存在）要再 PROPFIND 核实一次才算数；建过的目录本页内不再重复建。 */
const ensuredDirs = new Set();
async function ensureRemoteDir(config, relPath) {
    const parts = String(relPath).split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        const key = `${config.serverUrl}/${current}`;
        if (ensuredDirs.has(key)) {
            continue;
        }
        try {
            // MKCOL 不带 body：带 XML 体的 MKCOL 会被 mod_dav（InfiniCLOUD/TeraCLOUD）与
            // go-webdav（OpenList/Alist）以 415 拒绝；空体建目录是各家都接受的标准写法。
            // 经 Cloudflare 隧道的 chunked 问题由 CORS 代理的规范化兜底，不用再靠 body 绕。
            await davFetch(config, current, { method: 'MKCOL' });
        } catch (err) {
            if (err.status === 405) {
                // 405 不等于目录真的存在：核实一次，不是目录就直接报错，别往下传几百个文件再 409
                if (await remoteDirExists(config, current)) {
                    ensuredDirs.add(key);
                    continue; // 真的存在
                }
                throw new Error(`目录 ${current} 建不出来：服务器对建目录请求回了 405（已存在），但该路径并不是一个已存在的目录。请检查 WebDAV 地址是否正确、账号是否有写入权限，或先在网盘网页里手动建好这个目录再同步。`);
            }
            throw err;
        }
        ensuredDirs.add(key);
    }
}

/** 测试连接：按当前渠道测。WebDAV 是 PROPFIND 根目录，404 就试着建出来；GitHub 是读仓库与分支。 */
async function testConnection() {
    if (getChannel() === 'github') {
        return testGithubConnection();
    }
    const config = getDavConfig();
    const base = getRemoteDir();
    try {
        await davFetch(config, base, { method: 'PROPFIND', depth: 0, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>' });
        return `连接成功，目录 ${base} 已存在。`;
    } catch (err) {
        if (err.status === 404) {
            await ensureRemoteDir(config, base);
            return `连接成功，目录 ${base} 不存在，已新建。`;
        }
        throw err;
    }
}

// ---- GitHub 渠道 ----
// 逐文件同步到 GitHub 仓库：不用 Contents API 逐个文件提交（几百个文件就是几百个 commit），
// 改走 Git Data API，一次同步只打一个 commit：
//   1. GET 递归 tree，拿到仓库现状（只传变了的文件）；
//   2. 变了的文件逐个 POST /git/blobs（可并发）；
//   3. POST /git/trees（以旧 tree 为底，只换变了的文件）、POST /git/commits、PATCH ref。
// 空仓库（还没有任何 commit）时 ref 不存在，首次同步直接建 ref。
// 认证用 PAT（classic 勾 repo，或 fine-grained 给该仓库 Contents 读写），只存扩展设置里。

function getGithubConfig() {
    const settings = getSettings();
    const repo = String(settings.githubRepo || '').trim().replace(/^\/+|\/+$/g, '');
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
        throw new Error('先在扩展设置里填 GitHub 仓库，格式是 owner/repo。');
    }
    if (!settings.githubToken) {
        throw new Error('先在扩展设置里填 GitHub 个人访问令牌（PAT）。');
    }
    const [owner, name] = repo.split('/');
    return { owner, repo: name, branch: String(settings.githubBranch || '').trim() || 'main', token: settings.githubToken };
}

async function githubFetch(config, path, { method = 'GET', body, timeoutMs } = {}) {
    if (timeoutMs === undefined) {
        // blob 上传/下载可能传大文件（背景图），不限时；其余 30 秒超时
        timeoutMs = path.includes('/git/blobs') ? 0 : 30000;
    }
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    let response;
    try {
        response = await fetch(`https://api.github.com${path}`, {
            method,
            headers: {
                'Authorization': `Bearer ${config.token}`,
                'Accept': 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal,
        });
    } catch (err) {
        if (err?.name === 'TimeoutError') {
            throw new Error(`GitHub 请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）。先检查网络，稍后再试。`);
        }
        throw new Error(`连不上 GitHub API（${err?.message || '网络错误'}）。先检查网络，稍后再试。`);
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        let detail = '';
        try { detail = JSON.parse(text).message || ''; } catch { /* 非 JSON */ }
        if (response.status === 401) {
            const err = new Error('GitHub 令牌无效或已过期：请检查扩展设置里的 PAT（classic 令牌要勾 repo 权限）。');
            err.status = 401;
            throw err;
        }
        if (response.status === 403 && /rate limit/i.test(detail)) {
            const err = new Error('GitHub API 限流了：每小时 5000 次调用已用完，等一小时再同步。');
            err.status = 403;
            throw err;
        }
        if (response.status === 404) {
            const err = new Error(`GitHub 找不到 ${path}：请检查仓库名和分支名对不对，仓库是不是还没建。`);
            err.status = 404;
            throw err;
        }
        const err = new Error(`GitHub API ${method} ${path} 失败：${response.status} ${detail || text.slice(0, 200) || response.statusText}`);
        err.status = response.status;
        throw err;
    }
    return response.json();
}

/** 取分支现状：{refSha, treeSha}；空仓库（无 commit）返回 {refSha: null, treeSha: null}。 */
async function githubGetBase(config) {
    let ref;
    try {
        ref = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/ref/heads/${encodeURIComponent(config.branch)}`);
    } catch (err) {
        if (err.status === 404 || err.status === 409) {
            // 分支不存在（404）或仓库还是空的、没有任何 commit（409 Git Repository is empty）：
            // 先确认仓库本身在不在
            await githubFetch(config, `/repos/${config.owner}/${config.repo}`);
            return { refSha: null, treeSha: null }; // 空仓库，首次 push 会建分支
        }
        throw err;
    }
    const commit = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/commits/${ref.object.sha}`);
    return { refSha: ref.object.sha, treeSha: commit.tree.sha };
}


async function githubSeedEmptyRepo(config) {
    const text = '# SillyTavern 备份\n\n本仓库由 SillyTavern「云端同步」扩展自动维护，备份数据在 data/<账号>/ 目录下。\n请勿手动修改 data/ 下的文件，以免与同步冲突。\n';
    const content = btoa(unescape(encodeURIComponent(text)));
    await githubFetch(config, `/repos/${config.owner}/${config.repo}/contents/README.md`, {
        method: 'PUT',
        body: { message: '初始化备份仓库', content, branch: config.branch },
    });
}


/** 列出仓库里 base 目录下的全部文件：{files: {relPath -> {sha, size}}, warnings: []}。 */
async function githubListFiles(config, treeSha, base) {
    if (!treeSha) {
        return { files: {}, warnings: [] };
    }
    const data = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/trees/${treeSha}?recursive=1`);
    const files = {};
    const prefix = `${base}/`;
    for (const entry of data.tree || []) {
        if (entry.type !== 'blob' || !entry.path.startsWith(prefix)) {
            continue;
        }
        files[entry.path.slice(prefix.length)] = { sha: entry.sha, size: entry.size || 0 };
    }
    return { files, warnings: [] };
}

/** GitHub 渠道的变化判断：拿 blob 的 sha 比对（tree 里没有时间戳）。 */
function githubRemoteChanged(remoteEntry, manifestEntry) {
    if (!manifestEntry) {
        return true;
    }
    if (!remoteEntry) {
        return false;
    }
    return manifestEntry.sha !== remoteEntry.sha;
}

/** Blob 转 base64（FileReader 是异步的）。 */
function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || '');
            resolve(result.includes(',') ? result.split(',')[1] : result);
        };
        reader.onerror = () => reject(new Error('文件转 base64 失败。'));
        reader.readAsDataURL(blob);
    });
}

/** base64 转 Blob（下载恢复时用）。 */
function base64ToBlob(b64, type) {
    const binary = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: type || 'application/octet-stream' });
}

async function githubUploadBlob(config, blob) {
    const content = await blobToBase64(blob);
    const data = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/blobs`, {
        method: 'POST',
        body: { content, encoding: 'base64' },
    });
    return data.sha;
}

/** 把一批已上传的 blob 一次性打成一个 commit 并推到分支上。 */
async function githubCommitFiles(config, base, ghBase, uploads, modeName, deletes = []) {
    const treeEntries = [
    ...uploads.map((u) => ({ path: `${base}/${u.remotePath}`, mode: '100644', type: 'blob', sha: u.sha })),
    ...deletes.map((remotePath) => ({ path: `${base}/${remotePath}`, mode: '100644', type: 'blob', sha: null })),
  ];
    const treeBody = ghBase.treeSha ? { base_tree: ghBase.treeSha, tree: treeEntries } : { tree: treeEntries };
    const tree = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/trees`, { method: 'POST', body: treeBody });
    const messageParts = [];
  if (uploads.length) messageParts.push(`上传 ${uploads.length} 个文件`);
  if (deletes.length) messageParts.push(`删除 ${deletes.length} 个文件`);
  const commitMessage = `SillyTavern 备份同步（${modeName}）：${messageParts.join('、') || '无变化'}`;
  const commitBody = ghBase.refSha
        ? { message: commitMessage, tree: tree.sha, parents: [ghBase.refSha] }
        : { message: commitMessage, tree: tree.sha, parents: [] };
    const commit = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/commits`, { method: 'POST', body: commitBody });
    if (ghBase.refSha) {
        await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/refs/heads/${encodeURIComponent(config.branch)}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
    } else {
        await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${config.branch}`, sha: commit.sha } });
    }
    return commit.sha;
}

async function githubDownloadBlob(config, sha) {
    const data = await githubFetch(config, `/repos/${config.owner}/${config.repo}/git/blobs/${sha}`);
    if (data.encoding !== 'base64') {
        throw new Error(`GitHub 文件 ${sha} 不是 base64 编码，下不下来。`);
    }
    return base64ToBlob(data.content || '', 'application/octet-stream');
}

/** 测试 GitHub 连接：仓库在、分支能读到就通。 */
async function testGithubConnection() {
    const config = getGithubConfig();
    const base = getGithubDir();
    const ghBase = await githubGetBase(config);
    if (!ghBase.refSha) {
        return `连接成功，仓库 ${config.owner}/${config.repo} 是空的，首次同步会自动建分支 ${config.branch}、把文件传到 ${base}/ 目录下。`;
    }
    const { files } = await githubListFiles(config, ghBase.treeSha, base);
    return `连接成功，仓库 ${config.owner}/${config.repo} 分支 ${config.branch}，${base}/ 目录下已有 ${Object.keys(files).length} 个文件。`;
}

// ---- 酒馆接口 ----
// 都走同源 fetch，登录态 cookie 自动带上；POST 必须带 X-CSRF-Token，
// 用 script.js 导出的 getRequestHeaders()（token 是页面里现成的）。
// 注意：聊天/预设/世界书/设置/群组都经服务端仓库访问，fs 与数据库模式都通，
// 不要假设能直接读磁盘。

async function lukerJson(method, path, body) {
    const response = await fetch(path, {
        method,
        headers: getRequestHeaders(),
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`酒馆接口 ${method} ${path} 失败：${response.status} ${text.slice(0, 200) || response.statusText}`);
    }
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function lukerText(method, path, body) {
    const response = await fetch(path, {
        method,
        headers: getRequestHeaders(),
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`酒馆接口 ${method} ${path} 失败：${response.status} ${text.slice(0, 200) || response.statusText}`);
    }
    return response.text();
}

/** multipart 上传（角色/背景/头像导入）：不要自己设 Content-Type。 */
async function lukerForm(path, formData) {
    const response = await fetch(path, {
        method: 'POST',
        headers: getRequestHeaders({ omitContentType: true }),
        body: formData,
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`酒馆接口 POST ${path} 失败：${response.status} ${text.slice(0, 200) || response.statusText}`);
    }
    return response.text();
}

/** 并发上限跑一批任务，返回 [{ok, value} | {ok: false, error}]。 */
async function runPool(tasks, limit) {
    const results = new Array(tasks.length);
    let next = 0;
    const workers = new Array(Math.min(limit, tasks.length)).fill(null).map(async () => {
        while (next < tasks.length) {
            const i = next++;
            try {
                results[i] = { ok: true, value: await tasks[i]() };
            } catch (err) {
                results[i] = { ok: false, error: err };
            }
        }
    });
    await Promise.all(workers);
    return results;
}

// ---- 本地清单 ----
// 每一项：{remotePath, kind, fingerprint, getData(), applyData(blob)}
// kind 决定下载恢复时走哪个写回接口；fingerprint 用于判断本地变没变。
// 远程路径按服务端目录树镜像（data/<账号>/…）：
//   data/<账号>/characters/<头像>.png、chats/<角色>/<文件>.jsonl、group chats/<群聊id>.jsonl、
//   groups/<id>.json、settings.json、OpenAI Settings/<名>.json（预设按磁盘文件夹名）、
//   worlds/<名>.json、backgrounds/<文件>、User Avatars/<文件>、backups/<账号>-<时间戳>.zip

function jsonBlob(obj) {
    return new Blob([typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)], { type: 'application/json' });
}

/** 把 Blob 存成浏览器下载（整包备份传不上去时的退路）。 */
function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

/** 同步 settings.json 时，去掉本扩展自己的 WebDAV 密码再上传（GitHub 令牌会跟着备份）；恢复时密码、远端账号等本机设置用本地的补回去。 */
function stripSyncSecrets(settingsText) {
    try {
        const obj = JSON.parse(settingsText);
        if (obj?.extension_settings?.[MODULE_NAME]) {
            obj.extension_settings[MODULE_NAME].password = '';
        }
        return JSON.stringify(obj);
    } catch {
        return settingsText;
    }
}

function restoreSyncSecrets(settingsText) {
    try {
        const obj = JSON.parse(settingsText);
        const local = getSettings();
        if (obj?.extension_settings?.[MODULE_NAME]) {
            obj.extension_settings[MODULE_NAME].password = local.password || '';
            obj.extension_settings[MODULE_NAME].username = local.username || obj.extension_settings[MODULE_NAME].username || '';
            obj.extension_settings[MODULE_NAME].serverUrl = local.serverUrl || obj.extension_settings[MODULE_NAME].serverUrl || '';
            obj.extension_settings[MODULE_NAME].githubToken = local.githubToken || obj.extension_settings[MODULE_NAME].githubToken || '';
            obj.extension_settings[MODULE_NAME].githubRepo = local.githubRepo || obj.extension_settings[MODULE_NAME].githubRepo || '';
            obj.extension_settings[MODULE_NAME].githubBranch = local.githubBranch || obj.extension_settings[MODULE_NAME].githubBranch || '';
            obj.extension_settings[MODULE_NAME].githubDir = local.githubDir || obj.extension_settings[MODULE_NAME].githubDir || '';
            obj.extension_settings[MODULE_NAME].remoteAccount = local.remoteAccount || '';
        }
        return JSON.stringify(obj);
    } catch {
        return settingsText;
    }
}

async function buildCharacterItems() {
    let cards;
    try {
        cards = await lukerJson('POST', '/api/characters/all', {});
    } catch {
        // 角色太多时 POST 版可能 500 overflow，改走 GET 资源版
        cards = await lukerJson('GET', `/api/characters/all?account=${encodeURIComponent(getCurrentUserHandle())}`);
    }
    if (!Array.isArray(cards)) {
        throw new Error('角色列表返回格式不对。');
    }
    return cards.filter((c) => c?.avatar).map((card) => {
        const avatar = String(card.avatar);
        const fingerprint = hashString(JSON.stringify(card));
        return {
            remotePath: `${userDataPrefix()}/characters/${avatar}`,
            kind: 'character',
            fingerprint,
            meta: { avatar },
            getData: async () => {
                const response = await fetch(`/characters/${encodeURIComponent(avatar)}`);
                if (!response.ok) {
                    throw new Error(`角色图 ${avatar} 下载失败：${response.status}`);
                }
                return response.blob();
            },
            applyData: async (blob) => {
                const form = new FormData();
                form.append('avatar', blob, avatar);
                form.append('file_type', 'png');
                // preserved_name 必须带 .png 后缀：TT 校验要求以 .png 结尾（不带会 400 invalid preserved_name）；
                // 酒馆那边用 path.parse 取 stem，带后缀也不影响
                form.append('preserved_name', avatar);
                await lukerForm('/api/characters/import', form);
            },
        };
    });
}

async function buildChatItems(characters) {
    const items = [];
    const tasks = characters.map((card) => async () => {
        const avatar = String(card.avatar);
        const charDir = stripPngExt(avatar);
        const list = await lukerJson('POST', '/api/characters/chats', { avatar_url: avatar, metadata: true });
        if (!Array.isArray(list)) {
            return;
        }
        for (const entry of list) {
            const fileName = String(entry.file_name || '');
            if (!fileName) {
                continue;
            }
            const fingerprint = `${entry.sort_time || ''}|${entry.chat_items || ''}|${entry.file_size || ''}`;
            items.push({
                remotePath: `${userDataPrefix()}/chats/${charDir}/${fileName}`,
                kind: 'chat',
                fingerprint,
                meta: { avatar, fileName },
                getData: async () => {
                    const text = await lukerText('POST', '/api/chats/export', { file: fileName, avatar_url: avatar, is_group: false, format: 'jsonl', exportfilename: fileName });
                    return new Blob([text], { type: 'application/x-ndjson' });
                },
                applyData: async (blob) => {
                    const text = await blob.text();
                    const lines = text.split('\n').filter((l) => l.trim());
                    if (!lines.length) {
                        throw new Error(`聊天 ${fileName} 内容为空。`);
                    }
                    const chat = lines.map((l) => JSON.parse(l));
                    await lukerJson('POST', '/api/chats/save', { avatar_url: avatar, file_name: stripJsonlExt(fileName), chat, force: true });
                },
            });
        }
    });
    await runPool(tasks, CONCURRENCY);
    return items;
}

async function buildGroupItems() {
    const items = [];
    const groups = await lukerJson('POST', '/api/groups/all', {});
    if (!Array.isArray(groups)) {
        return items;
    }
    for (const group of groups) {
        const id = String(group.id || '');
        if (!id) {
            continue;
        }
        items.push({
            remotePath: `${userDataPrefix()}/groups/${id}.json`,
            kind: 'group',
            fingerprint: hashString(JSON.stringify(group)),
            meta: { id },
            getData: async () => jsonBlob(group),
            applyData: async (blob) => {
                const obj = JSON.parse(await blob.text());
                await lukerJson('POST', '/api/groups/edit', obj);
            },
        });
        const chatIds = Array.isArray(group.chats) ? group.chats : [];
        for (const chatId of chatIds) {
            const cid = String(chatId || '');
            if (!cid) {
                continue;
            }
            let info = null;
            try {
                info = await lukerJson('POST', '/api/chats/group/info', { id: cid });
            } catch { /* 没有元数据就用空指纹，首次必传 */ }
            const fingerprint = info ? `${info.sort_time || ''}|${info.chat_items || ''}|${info.file_size || ''}` : '';
            items.push({
                remotePath: `${userDataPrefix()}/group chats/${cid}.jsonl`,
                kind: 'groupChat',
                fingerprint,
                meta: { id: cid },
                getData: async () => {
                    const text = await lukerText('POST', '/api/chats/export', { file: cid, is_group: true, format: 'jsonl', exportfilename: `${cid}.jsonl` });
                    return new Blob([text], { type: 'application/x-ndjson' });
                },
                applyData: async (blob) => {
                    const text = await blob.text();
                    const lines = text.split('\n').filter((l) => l.trim());
                    if (!lines.length) {
                        throw new Error(`群聊 ${cid} 内容为空。`);
                    }
                    const chat = lines.map((l) => JSON.parse(l));
                    await lukerJson('POST', '/api/chats/group/save', { id: cid, chat, force: true });
                },
            });
        }
    }
    return items;
}

async function buildSettingsItem() {
    const resp = await lukerJson('POST', '/api/settings/get', {});
    const settingsText = String(resp?.settings || '');
    if (!settingsText) {
        throw new Error('设置读取为空。');
    }
    return {
        remotePath: `${userDataPrefix()}/settings.json`,
        kind: 'setting',
        fingerprint: hashString(settingsText),
        meta: {},
        getData: async () => jsonBlob(stripSyncSecrets(settingsText)),
        applyData: async (blob) => {
            const text = restoreSyncSecrets(await blob.text());
            await lukerJson('POST', '/api/settings/save', JSON.parse(text));
        },
    };
}

async function buildPresetItems() {
    const items = [];
    const handle = getCurrentUserHandle();
    let unsupportedList = false;
    for (const apiId of PRESET_API_IDS) {
        let list;
        try {
            list = unwrapResource(await lukerJson('GET', `/api/presets/list?apiId=${encodeURIComponent(apiId)}&account=${encodeURIComponent(handle)}`));
        } catch (err) {
            // 列表读失败不能静默吞掉，否则预设恒为 0 还查不到原因（v1.0.0–v1.0.3 踩过：
            // 资源接口缺 ?account= 直接回 403）
            // 有的客户端（TT 酒馆）根本没提供 /api/presets/list：9 个 apiId 会全报
            // 同一个 404，合并成一条说明，别刷屏
            if (String(err?.message || err).includes('Unsupported endpoint')) {
                unsupportedList = true;
                continue;
            }
            inventoryWarnings.push(`预设（${apiId}）：列表读取失败：${err?.message || err}`);
            continue;
        }
        const names = Array.isArray(list?.names) ? list.names : [];
        for (const name of names) {
            const preset = unwrapResource(await lukerJson('GET', `/api/presets/get?apiId=${encodeURIComponent(apiId)}&name=${encodeURIComponent(name)}&account=${encodeURIComponent(handle)}`));
            items.push({
                remotePath: `${userDataPrefix()}/${PRESET_DIRS[apiId] || apiId}/${name}.json`,
                kind: 'preset',
                fingerprint: hashString(JSON.stringify(preset)),
                meta: { apiId, name },
                getData: async () => jsonBlob(preset),
                applyData: async (blob) => {
                    await lukerJson('POST', '/api/presets/save', { apiId, name, preset: JSON.parse(await blob.text()) });
                },
            });
        }
    }
    if (unsupportedList && !items.length) {
        inventoryWarnings.push('预设：当前酒馆不支持预设列表接口（/api/presets/list），无法列出本地预设；拉取仍会从云端下载，上传预设不可用');
    }
    return items;
}

async function buildLorebookItems() {
    const handle = getCurrentUserHandle();
    let list;
    try {
        list = unwrapResource(await lukerJson('GET', `/api/worldinfo/list?account=${encodeURIComponent(handle)}`));
    } catch (err) {
        // 有的客户端（TT 酒馆 2.5.0 之前）没提供 /api/worldinfo/list：记一条说明就够了，
        // 别让整个清单构建抛错；拉取仍会从云端下载，上传世界书不可用
        if (String(err?.message || err).includes('Unsupported endpoint')) {
            inventoryWarnings.push('世界书：当前酒馆不支持世界书列表接口（/api/worldinfo/list），无法列出本地世界书；拉取仍会从云端下载，上传世界书不可用（TT 2.5.0 及以上已提供该接口）');
            return [];
        }
        throw err;
    }
    const names = Array.isArray(list?.names) ? list.names : [];
    if (!names.length) {
        return [];
    }
    const batch = await lukerJson('POST', '/api/worldinfo/get-batch', { names });
    const data = batch?.data || {};
    return names.map((name) => {
        const doc = data[name] || { entries: {} };
        return {
            remotePath: `${userDataPrefix()}/worlds/${name}.json`,
            kind: 'lorebook',
            fingerprint: hashString(JSON.stringify(doc)),
            meta: { name },
            getData: async () => jsonBlob(doc),
            applyData: async (blob) => {
                await lukerJson('POST', '/api/worldinfo/edit', { name, data: JSON.parse(await blob.text()) });
            },
        };
    });
}

async function buildBackgroundItems() {
    const resp = await lukerJson('POST', '/api/backgrounds/all', {});
    const images = Array.isArray(resp?.images) ? resp.images : [];
    return images.map((img) => {
        const filename = String(img.filename || '');
        return {
            remotePath: `${userDataPrefix()}/backgrounds/${filename}`,
            kind: 'background',
            fingerprint: '', // 二进制文件：指纹在清单构建后用 HEAD 补
            meta: { filename },
            getData: async () => {
                const response = await fetch(`/backgrounds/${encodeURIComponent(filename)}`);
                if (!response.ok) {
                    throw new Error(`背景图 ${filename} 下载失败：${response.status}`);
                }
                return response.blob();
            },
            applyData: async (blob) => {
                const form = new FormData();
                form.append('avatar', blob, filename);
                await lukerForm('/api/backgrounds/upload', form);
            },
        };
    }).filter((i) => i.meta.filename);
}

async function buildAvatarItems() {
    const names = await lukerJson('POST', '/api/avatars/get', {});
    if (!Array.isArray(names)) {
        return [];
    }
    return names.map((filename) => ({
        remotePath: `${userDataPrefix()}/User Avatars/${filename}`,
        kind: 'avatar',
        fingerprint: '', // 二进制文件：指纹在清单构建后用 HEAD 补
        meta: { filename: String(filename) },
        getData: async () => {
            const response = await fetch(`/User%20Avatars/${encodeURIComponent(filename)}`);
            if (!response.ok) {
                throw new Error(`头像 ${filename} 下载失败：${response.status}`);
            }
            return response.blob();
        },
        applyData: async (blob) => {
            const form = new FormData();
            form.append('avatar', blob, filename);
            form.append('overwrite_name', filename);
            await lukerForm('/api/avatars/upload', form);
        },
    }));
}

/** 二进制文件（背景、头像）用 HEAD 的 Last-Modified + 大小当指纹，不用下整文件。 */
async function fillBinaryFingerprints(items) {
    const tasks = items.filter((i) => (i.kind === 'background' || i.kind === 'avatar') && !i.fingerprint).map((item) => async () => {
        const url = item.kind === 'background'
            ? `/backgrounds/${encodeURIComponent(item.meta.filename)}`
            : `/User%20Avatars/${encodeURIComponent(item.meta.filename)}`;
        try {
            const response = await fetch(url, { method: 'HEAD' });
            if (!response.ok) {
                return;
            }
            const lastModified = response.headers.get('last-modified') || '';
            const length = response.headers.get('content-length') || '';
            if (lastModified || length) {
                item.fingerprint = `${lastModified}|${length}`;
            }
        } catch { /* HEAD 不通就留空指纹，首次必传 */ }
    });
    await runPool(tasks, CONCURRENCY);
}

/** 清单构建时各分类自己记的非致命失败（比如某类预设列表读失败），汇总里要让用户看到。 */
let inventoryWarnings = [];

/** 按设置里的范围，拼出本地全部待同步项。 */
async function buildLocalInventory() {
    inventoryWarnings = [];
    const settings = getSettings();
    const scope = settings.scope;
    const items = [];
    let characters = [];
    if (scope.characters || scope.chats) {
        try {
            characters = await lukerJson('POST', '/api/characters/all', {});
            if (!Array.isArray(characters)) {
                characters = [];
            }
        } catch {
            characters = await lukerJson('GET', `/api/characters/all?account=${encodeURIComponent(getCurrentUserHandle())}`);
            if (!Array.isArray(characters)) {
                characters = [];
            }
        }
    }
    const builders = [];
    const builderNames = [];
    if (scope.characters) {
        builderNames.push('角色卡');
        builders.push((async () => items.push(...await buildCharacterItems()))());
    }
    if (scope.chats) {
        builderNames.push('聊天记录');
        builders.push((async () => items.push(...await buildChatItems(characters)))());
    }
    if (scope.groups) {
        builderNames.push('群组');
        builders.push((async () => items.push(...await buildGroupItems()))());
    }
    if (scope.settings) {
        builderNames.push('设置');
        builders.push((async () => items.push(await buildSettingsItem()))());
    }
    if (scope.presets) {
        builderNames.push('预设');
        builders.push((async () => items.push(...await buildPresetItems()))());
    }
    if (scope.lorebooks) {
        builderNames.push('世界书');
        builders.push((async () => items.push(...await buildLorebookItems()))());
    }
    if (scope.backgrounds) {
        builderNames.push('背景图');
        builders.push((async () => items.push(...await buildBackgroundItems()))());
    }
    if (scope.avatars) {
        builderNames.push('用户头像');
        builders.push((async () => items.push(...await buildAvatarItems()))());
    }
    const results = await Promise.allSettled(builders);
    const failedDetails = results
        .map((r, i) => (r.status === 'rejected' ? `${builderNames[i]}：${r.reason?.message || r.reason}` : null))
        .filter(Boolean);
    failedDetails.push(...inventoryWarnings);
    if (failedDetails.length) {
        console.warn('[webdav-sync] 部分分类清单构建失败', failedDetails);
    }
    await fillBinaryFingerprints(items);
    return { items, failedCount: failedDetails.length, failedDetails };
}

// ---- 同步引擎 ----
// 三种模式共用一份本地清单 + 一份网盘清单 + 一份上次同步的 manifest：
//   push：本地有、网盘没有 → 传；本地指纹与 manifest 不同 → 传；其余跳过。
//         本地和网盘相对上次都变了 → 记一次冲突（本地赢，直接覆盖），汇总里告诉用户。
//   pull：网盘文件相对 manifest 变了（或没有 manifest 记录）→ 下载覆盖本地。
//         本地独有的不动。
//   merge：只下载网盘上有、本地没有的；本地已有的一个都不碰。

/** 从远程路径反推类型与参数（pull/merge 下载恢复时用）。 */
function parseRemotePath(relPath) {
    const parts = String(relPath).split('/');
    // 新布局：data/<账号>/…（与服务端磁盘目录树一致，v1.2.0 起）
    if (parts[0] === 'data' && parts.length >= 3) {
        const head = parts[2];
        const rest = parts.slice(3);
        if (head === 'characters' && rest.length === 1) {
            return { kind: 'character', avatar: rest[0] };
        }
        if (head === 'chats' && rest.length === 2) {
            return { kind: 'chat', charDir: rest[0], fileName: rest[1] };
        }
        if (head === 'group chats' && rest.length === 1) {
            return { kind: 'groupChat', id: stripJsonlExt(rest[0]) };
        }
        if (head === 'groups' && rest.length === 1) {
            return { kind: 'group', id: stripJsonlExt(rest[0]) };
        }
        if (head === 'settings.json' && rest.length === 0) {
            return { kind: 'setting' };
        }
        const presetDirs = ['KoboldAI Settings', 'NovelAI Settings', 'TextGen Settings', 'OpenAI Settings', 'instruct', 'context', 'sysprompt', 'reasoning'];
        if (rest.length === 1 && presetDirs.includes(head)) {
            // kobold 与 koboldhorde 共用 KoboldAI Settings，拉回来时按 kobold 存，
            // 磁盘上本来就是同一个文件，不影响
            const apiId = Object.keys(PRESET_DIRS).find((k) => PRESET_DIRS[k] === head) || head;
            return { kind: 'preset', apiId, name: stripJsonExt(rest[0]) };
        }
        if (head === 'worlds' && rest.length === 1) {
            return { kind: 'lorebook', name: stripJsonExt(rest[0]) };
        }
        if (head === 'backgrounds' && rest.length === 1) {
            return { kind: 'background', filename: rest[0] };
        }
        if (head === 'User Avatars' && rest.length === 1) {
            return { kind: 'avatar', filename: rest[0] };
        }
    }
    // 旧布局（v1.1.0 以前）：还能认出来，老备份照样能拉回来，不会变砖
    const head = parts[0];
    if (head === 'characters' && parts.length === 2) {
        return { kind: 'character', avatar: parts[1] };
    }
    if (head === 'chats' && parts.length === 3) {
        return { kind: 'chat', charDir: parts[1], fileName: parts[2] };
    }
    if (head === 'groupChats' && parts.length === 2) {
        return { kind: 'groupChat', id: stripJsonlExt(parts[1]) };
    }
    if (head === 'groups' && parts.length === 2) {
        return { kind: 'group', id: stripJsonlExt(parts[1]) };
    }
    if (head === 'settings' && parts[1] === 'settings.json') {
        return { kind: 'setting' };
    }
    if (head === 'presets' && parts.length === 3) {
        return { kind: 'preset', apiId: parts[1], name: stripJsonExt(parts[2]) };
    }
    if (head === 'lorebooks' && parts.length === 2) {
        return { kind: 'lorebook', name: stripJsonExt(parts[1]) };
    }
    if (head === 'backgrounds' && parts.length === 2) {
        return { kind: 'background', filename: parts[1] };
    }
    if (head === 'avatars' && parts.length === 2) {
        return { kind: 'avatar', filename: parts[1] };
    }
    return null;
}

/** 按类型把网盘上下来的内容写回酒馆（与清单项的 applyData 同一套接口）。 */
async function applyRemoteFile(relPath, blob) {
    const parsed = parseRemotePath(relPath);
    if (!parsed) {
        throw new Error(`不知道 ${relPath} 是什么类型，跳过。`);
    }
    if (parsed.kind === 'character') {
        const form = new FormData();
        form.append('avatar', blob, parsed.avatar);
        form.append('file_type', 'png');
        // preserved_name 必须带 .png 后缀（TT 校验要求，见上）
        form.append('preserved_name', parsed.avatar);
        await lukerForm('/api/characters/import', form);
        return;
    }
    if (parsed.kind === 'chat') {
        const text = await blob.text();
        const lines = text.split('\n').filter((l) => l.trim());
        if (!lines.length) {
            throw new Error(`聊天 ${parsed.fileName} 内容为空。`);
        }
        const chat = lines.map((l) => JSON.parse(l));
        await lukerJson('POST', '/api/chats/save', { avatar_url: `${parsed.charDir}.png`, file_name: stripJsonlExt(parsed.fileName), chat, force: true });
        return;
    }
    if (parsed.kind === 'groupChat') {
        const text = await blob.text();
        const lines = text.split('\n').filter((l) => l.trim());
        if (!lines.length) {
            throw new Error(`群聊 ${parsed.id} 内容为空。`);
        }
        const chat = lines.map((l) => JSON.parse(l));
        await lukerJson('POST', '/api/chats/group/save', { id: parsed.id, chat, force: true });
        return;
    }
    if (parsed.kind === 'group') {
        await lukerJson('POST', '/api/groups/edit', JSON.parse(await blob.text()));
        return;
    }
    if (parsed.kind === 'setting') {
        const text = restoreSyncSecrets(await blob.text());
        await lukerJson('POST', '/api/settings/save', JSON.parse(text));
        return;
    }
    if (parsed.kind === 'preset') {
        await lukerJson('POST', '/api/presets/save', { apiId: parsed.apiId, name: parsed.name, preset: JSON.parse(await blob.text()) });
        return;
    }
    if (parsed.kind === 'lorebook') {
        await lukerJson('POST', '/api/worldinfo/edit', { name: parsed.name, data: JSON.parse(await blob.text()) });
        return;
    }
    if (parsed.kind === 'background') {
        const form = new FormData();
        form.append('avatar', blob, parsed.filename);
        await lukerForm('/api/backgrounds/upload', form);
        return;
    }
    if (parsed.kind === 'avatar') {
        const form = new FormData();
        form.append('avatar', blob, parsed.filename);
        form.append('overwrite_name', parsed.filename);
        await lukerForm('/api/avatars/upload', form);
        return;
    }
    throw new Error(`不知道 ${relPath} 是什么类型，跳过。`);
}

function remoteChangedSinceManifest(remoteEntry, manifestEntry) {
    if (!manifestEntry) {
        return true; // 没记录 = 当作变了（首次同步）
    }
    if (!remoteEntry) {
        return false;
    }
    const remoteTime = Date.parse(remoteEntry.lastModified || '') || 0;
    const manifestTime = Number(manifestEntry.mtime || 0);
    if (remoteTime && manifestTime && remoteTime > manifestTime + 1000) {
        return true;
    }
    if (manifestEntry.size !== undefined && remoteEntry.size !== undefined && manifestEntry.size !== remoteEntry.size) {
        return true;
    }
    return false;
}

// ---- 同步进度提示框 ----
// 注意：酒馆的 toastr 默认会转义 HTML（slash-commands.js 注释：toastr is set up by
// default to escape HTML），往 toastr 里塞 <div> 只会原样显示成代码——
// v1.0.2–v1.0.4 的进度条就是这么“消失”的。所以进度条不用 toastr，
// 直接在页面顶部挂一个 fixed 悬浮条（全内联样式，不依赖 style.css 是否加载到）。
let syncProgressEl = null;

function showSyncProgressToast(text) {
    hideSyncProgressToast();
    const el = document.createElement('div');
    el.id = 'webdav-sync-progress-overlay';
    el.style.cssText = 'position:fixed;left:12px;right:12px;top:calc(var(--topBarBlockSize, 36px) + 8px);z-index:99999;background:rgba(20,20,20,0.92);color:#fff;border:1px solid #555;border-radius:8px;padding:10px 12px;font-size:14px;box-shadow:0 2px 12px rgba(0,0,0,0.5);';
    const barWrap = document.createElement('div');
    barWrap.className = 'webdav-sync-progress indeterminate';
    barWrap.style.cssText = 'height:8px;background:rgba(255,255,255,0.2);border-radius:4px;overflow:hidden;';
    const bar = document.createElement('div');
    bar.className = 'webdav-sync-progress-bar';
    bar.style.cssText = 'height:100%;width:30%;background:#4caf50;border-radius:4px;';
    barWrap.appendChild(bar);
    const label = document.createElement('div');
    label.className = 'webdav-sync-progress-text';
    label.style.cssText = 'margin-top:6px;';
    label.textContent = text;
    el.appendChild(barWrap);
    el.appendChild(label);
    document.body.appendChild(el);
    syncProgressEl = el;
}

function updateSyncProgress(done, total, text) {
    if (!syncProgressEl) {
        return;
    }
    if (total > 0) {
        const wrap = syncProgressEl.querySelector('.webdav-sync-progress');
        const bar = syncProgressEl.querySelector('.webdav-sync-progress-bar');
        if (wrap) {
            wrap.classList.remove('indeterminate');
        }
        if (bar) {
            bar.style.width = `${Math.round((done / total) * 100)}%`;
        }
    }
    if (text !== undefined) {
        const label = syncProgressEl.querySelector('.webdav-sync-progress-text');
        if (label) {
            label.textContent = text;
        }
    }
}

function hideSyncProgressToast() {
    if (syncProgressEl) {
        syncProgressEl.remove();
        syncProgressEl = null;
    }
    const stale = document.getElementById('webdav-sync-progress-overlay');
    if (stale) {
        stale.remove();
    }
}

/** 给一批任务包上进度计数：每完成一个就推一次进度条。 */
function trackProgress(tasks, total, label) {
    let done = 0;
    updateSyncProgress(0, total, `${label}… 0/${total}`);
    return tasks.map((task) => async () => {
        try {
            await task();
        } finally {
            done++;
            updateSyncProgress(done, total, `${label}… ${done}/${total}`);
        }
    });
}

// ---- 同步删除 ----
// 只删曾经同步过的文件（manifest 里有记录）：本地 / 远程清单里没有了，
// 说明那一边删了文件，同步时另一边也删掉。settings.json 永远不删，
// backups/ 下的整包备份也不删，合并模式下不删。
// 清单不完整（本地清单构建失败 / 远程清单有警告）或清单为空时不删，
// 避免一次读取失败把另一边的文件全删光。
// push：本地删了 → 云端删；pull：云端删了 → 本地删。
// 删除只看 manifest，不看本地 / 远程清单本身。
function deletionCandidates(manifest, presentPaths) {
  const prefix = `${userDataPrefix()}/`;
  return Object.keys(manifest).filter((relPath) => {
    if (!relPath.startsWith(prefix)) return false;
    if (relPath === `${userDataPrefix()}/settings.json`) return false;
    if (relPath.split('/').includes('backups')) return false;
    if (!parseRemotePath(relPath)) return false;
    return !presentPaths.has(relPath);
  });
}

async function deleteLocalFile(relPath) {
  const parsed = parseRemotePath(relPath);
  if (!parsed || parsed.kind === 'setting') {
    return;
  }
  let path;
  let body;
  switch (parsed.kind) {
    case 'character':
      path = '/api/characters/delete';
      body = { avatar_url: parsed.avatar };
      break;
    case 'chat':
      path = '/api/chats/delete';
      body = { avatar_url: parsed.charDir, chatfile: parsed.fileName };
      break;
    case 'groupChat':
      path = '/api/chats/group/delete';
      body = { id: parsed.id };
      break;
    case 'group':
      path = '/api/groups/delete';
      body = { id: stripJsonExt(parsed.id) };
      break;
    case 'preset':
      path = '/api/presets/delete';
      body = { apiId: parsed.apiId, name: parsed.name };
      break;
    case 'lorebook':
      path = '/api/worldinfo/delete';
      body = { name: parsed.name };
      break;
    case 'background':
      path = '/api/backgrounds/delete';
      body = { bg: parsed.filename };
      break;
    case 'avatar':
      path = '/api/avatars/delete';
      body = { avatar: parsed.filename };
      break;
    default:
      return;
  }
  const response = await fetch(path, {
    method: 'POST',
    headers: getRequestHeaders(),
    body: JSON.stringify(body),
  });
  if (response.status === 404 || response.status === 400) {
    return; // 已经删了，不算错
  }
  if (!response.ok) {
    throw new Error(`本地删除失败：${response.status}`);
  }
}
async function runSync(mode) {
    if (isSyncing) {
        toastr.warning('正在同步，等这次完成再点。', '云端同步');
        return;
    }
    const settings = getSettings();
    let modeName = SYNC_MODES[mode] || mode;
    if (mode === 'push' && settings.pushMerge) modeName = '本地上传合并到云端';
    if (mode === 'pull' && settings.pullMerge) modeName = '拉取云端合并到本地';
    isSyncing = true;
    ensuredDirs.clear(); // 每轮重建一次目录缓存：网盘上删了目录、上一轮的缓存会以为还在，直接跳过 MKCOL 全是 409
    showSyncProgressToast(`正在准备清单（${modeName}）…`);
    const counts = { uploaded: 0, downloaded: 0, skipped: 0, conflicts: 0, failed: 0, remoteUpdated: 0, deleted: 0 };
    const errors = [];
    const warnings = [];
    try {
        const channel = getChannel();
        const isGithub = channel === 'github';
        const config = isGithub ? getGithubConfig() : getDavConfig();
        const base = isGithub ? getGithubDir() : getRemoteDir();
        if (!isGithub) {
            await ensureRemoteDir(config, base);
        }
        setStatus(`正在同步（${modeName}）…`);
        const { items, failedCount, failedDetails } = await buildLocalInventory();
        if (mode === 'push') {
            // 上传模式：清单不完整就传不全，算失败
            if (failedCount) {
                counts.failed += failedCount;
            }
            if (failedDetails.length) {
                errors.push(...failedDetails);
            }
        } else if (failedDetails.length) {
            // 拉取/合并模式：清单只影响跳过判断，云端文件照样下载；记为注意，不算失败
            warnings.push(...failedDetails);
        }
        const localByPath = new Map(items.map((i) => [i.remotePath, i]));
        let remoteFiles;
        let remoteWarnings = [];
        let baseMissing = false;
        let ghBase = null;
        if (isGithub) {
            ghBase = await githubGetBase(config);
            ({ files: remoteFiles, warnings: remoteWarnings } = await githubListFiles(config, ghBase.treeSha, base));
        } else {
            ({ files: remoteFiles, warnings: remoteWarnings, baseMissing } = await listRemoteRecursive(config, base));
        }
        if (remoteWarnings.length) {
            warnings.push(...remoteWarnings);
        }
        if (baseMissing) {
            // 根目录不存在（前面建目录那步没报错，说明服务器的 MKCOL 回应不可信）：
            // 直接停掉，别往下传几百个文件再一个个 409
            throw new Error(`网盘上的目录 ${base} 不存在，自动建目录也没有成功。请检查 WebDAV 地址是否正确、账号是否有写入权限，或先在网盘网页里手动建好 ${base} 这个目录再同步。`);
        }
        const manifest = isGithub ? settings.githubManifest : settings.manifest;

        if (mode === 'push') {

            if (isGithub && !ghBase.refSha && items.length) {
                // 空仓库：先建首个 commit，否则建 blob 会 409（Git Repository is empty）
                await githubSeedEmptyRepo(config);
                ghBase = await githubGetBase(config);
            }

            const ghUploads = []; // GitHub 渠道：先攒 blob，最后一次性打一个 commit
            const tasks = items.map((item) => async () => {
                const remoteEntry = remoteFiles[item.remotePath];
                const manifestEntry = manifest[item.remotePath];
                const localChanged = !manifestEntry || manifestEntry.fp !== item.fingerprint;
                const remoteChanged = isGithub ? githubRemoteChanged(remoteEntry, manifestEntry) : remoteChangedSinceManifest(remoteEntry, manifestEntry);
                if (settings.pushMerge && remoteEntry) {
                    counts.skipped++;
                    return; // 合并上传：云端已有的不覆盖
                }
                if (remoteEntry && !localChanged && !remoteChanged) {
                    counts.skipped++;
                    return;
                }
                if (remoteEntry && localChanged && remoteChanged) {
                    counts.conflicts++; // 两边都变了：按模式本地赢，直接覆盖
                }
                if (remoteEntry && !localChanged && remoteChanged) {
                    counts.remoteUpdated++; // 本地没变、云端变了：上传模式不管，等拉取模式处理
                    counts.skipped++;
                    return;
                }
                try {
                    const data = await item.getData();
                    if (isGithub) {
                        const sha = await githubUploadBlob(config, data);
                        ghUploads.push({ remotePath: item.remotePath, sha, size: data.size ?? 0, fp: item.fingerprint });
                    } else {
                        const parent = item.remotePath.split('/').slice(0, -1).join('/');
                        if (parent) {
                            await ensureRemoteDir(config, `${base}/${parent}`);
                        }
                        const putResp = await davFetch(config, `${base}/${item.remotePath}`, { method: 'PUT', body: data });
                        manifest[item.remotePath] = {
                            fp: item.fingerprint,
                            size: remoteFiles[item.remotePath]?.size ?? (data.size ?? 0),
                            mtime: Date.parse(putResp.headers.get('last-modified') || '') || Date.now(),
                        };
                        counts.uploaded++;
                    }
                } catch (err) {
                    counts.failed++;
                    errors.push(`${item.remotePath}：${err?.message || err}`);
                }
            });
            await runPool(trackProgress(tasks, items.length, `正在同步（${modeName}）`), CONCURRENCY);
            let pushDeletes = [];
          if (settings.syncDeletes && !settings.pushMerge && !failedDetails.length && items.length) {
    pushDeletes = deletionCandidates(manifest, localByPath);
  }
  if (isGithub && (ghUploads.length || pushDeletes.length)) {
                // GitHub 渠道：blob 都传完了，一次性打一个 commit 推上去；commit 成功才记 manifest
                try {
                    const commitSha = await githubCommitFiles(config, base, ghBase, ghUploads, modeName, pushDeletes);
                    const now = Date.now();
                    for (const u of ghUploads) {
                        manifest[u.remotePath] = { fp: u.fp, size: u.size, mtime: now, sha: u.sha };
                    }
                    for (const relPath of pushDeletes) {
        delete manifest[relPath];
      }
      counts.uploaded += ghUploads.length;
                    counts.deleted += pushDeletes.length;
        console.log('[webdav-sync] GitHub 同步 commit', commitSha);
                } catch (err) {
                    counts.failed += ghUploads.length + pushDeletes.length;
                    errors.push(`GitHub 提交失败：${err?.message || err}（${ghUploads.length + pushDeletes.length} 个文件的 blob 已上传但没提交，下次同步会重试）`);
                }
            } else if (!isGithub && pushDeletes.length) {
        showSyncProgressToast(`正在删除云端文件（${modeName}）…`);
        const deleteTasks = pushDeletes.map((relPath) => async () => {
          try {
            await davFetch(config, `${base}/${relPath}`, { method: 'DELETE' });
          } catch (err) {
            if (err?.status !== 404) {
              counts.failed++;
              errors.push(`${relPath}：${err?.message || err}`);
              return;
            }
          }
          delete manifest[relPath];
          counts.deleted++;
        });
        await runPool(trackProgress(deleteTasks, pushDeletes.length, `正在删除云端文件（${modeName}）`), CONCURRENCY);
      }
        } else if (mode === 'pull' || mode === 'merge') {
            const remotePaths = Object.keys(remoteFiles).filter((p) => parseRemotePath(p) && !p.split('/').includes('backups'));
            const tasks = remotePaths.map((relPath) => async () => {
                const manifestEntry = manifest[relPath];
                const remoteEntry = remoteFiles[relPath];
                const localItem = localByPath.get(relPath);
                if (mode === 'merge' || settings.pullMerge) {
                    if (localItem) {
                        counts.skipped++;
                        return; // 合并（模式或勾选）：本地已有的不动
                    }
                } else if (localItem && !(isGithub ? githubRemoteChanged(remoteEntry, manifestEntry) : remoteChangedSinceManifest(remoteEntry, manifestEntry))) {
                    counts.skipped++;
                    return; // 覆盖模式：云端相对上次没变，跳过
                }
                try {
                    const blob = isGithub
                        ? await githubDownloadBlob(config, remoteEntry.sha)
                        : await (await davFetch(config, `${base}/${relPath}`, { method: 'GET' })).blob();
                    await applyRemoteFile(relPath, blob);
                    manifest[relPath] = {
                        fp: localByPath.get(relPath)?.fingerprint || '',
                        size: remoteEntry.size,
                        mtime: isGithub ? Date.now() : (Date.parse(remoteEntry.lastModified || '') || Date.now()),
                        ...(isGithub ? { sha: remoteEntry.sha } : {}),
                    };
                    counts.downloaded++;
                } catch (err) {
                    counts.failed++;
                    errors.push(`${relPath}：${err?.message || err}`);
                }
            });
            await runPool(trackProgress(tasks, remotePaths.length, `正在同步（${modeName}）`), CONCURRENCY);
      let pullDeletes = [];
      if (settings.syncDeletes && mode !== 'merge' && !settings.pullMerge && !remoteWarnings.length && remotePaths.length) {
        pullDeletes = deletionCandidates(manifest, new Set(Object.keys(remoteFiles)));
      }
      if (pullDeletes.length) {
        showSyncProgressToast(`正在删除本地文件（${modeName}）…`);
        const deleteTasks = pullDeletes.map((relPath) => async () => {
          try {
            await deleteLocalFile(relPath);
            delete manifest[relPath];
            counts.deleted++;
          } catch (err) {
            counts.failed++;
            errors.push(`${relPath}：${err?.message || err}`);
          }
        });
        await runPool(trackProgress(deleteTasks, pullDeletes.length, `正在删除本地文件（${modeName}）`), 4);
      }
        }

        settings.lastSyncAt = new Date().toISOString();
        const parts = [`${modeName}完成`];
        if (counts.uploaded) parts.push(`上传 ${counts.uploaded} 个`);
        if (counts.downloaded) parts.push(`下载 ${counts.downloaded} 个`);
      if (counts.deleted) parts.push(`删除 ${counts.deleted} 个`);
        if (counts.skipped) parts.push(`跳过 ${counts.skipped} 个`);
        if (counts.conflicts) parts.push(`冲突 ${counts.conflicts} 个（按模式本地赢，已覆盖）`);
        if (counts.remoteUpdated) parts.push(`云端有更新 ${counts.remoteUpdated} 个（上传模式未下载）`);
        if (counts.failed) parts.push(`失败 ${counts.failed} 个`);
        if (errors.length) parts.push('失败详情：' + errors.slice(0, 10).join('；'));
        if (warnings.length) parts.push('注意：' + warnings.slice(0, 5).join('；'));
        if (errors.length) console.error('[webdav-sync] 同步失败详情', errors);
        const summary = `上次同步：${new Date(settings.lastSyncAt).toLocaleString()}（${modeName}）\n${parts.join('，')}。`;
        setStatus(summary);
        saveSettingsDebounced();
        if (counts.failed) {
            toastr.warning(summary, '云端同步');
        } else {
            toastr.success(summary, '云端同步');
        }
    } catch (err) {
        console.error('[webdav-sync] 同步失败', err);
        const msg = `同步失败：${err?.message || err}`;
        setStatus(msg);
        toastr.error(msg, '云端同步');
    } finally {
        hideSyncProgressToast();
        isSyncing = false;
    }
}

// ---- 整包备份 ----
// 调酒馆自带的整包备份接口，服务端把所选分类打成 zip 流回来，
// 扩展直接把 zip 传到网盘的 data/<账号>/backups/ 目录。默认不含 secrets.json。

function zipSelection() {
    const settings = getSettings();
    return {
        settings: true,
        secrets: !!settings.includeSecretsZip,
        characters: true,
        chats: true,
        lorebooks: true,
        presets: true,
        assets: true,
        extensions: true,
        globalExtensions: false,
        vectors: false,
    };
}

async function runZipBackup() {
    if (isZipping) {
        toastr.warning('正在整包备份，等这次完成再点。', '云端同步');
        return;
    }
    isZipping = true;
    showSyncProgressToast('正在打包上传整包备份…');
    try {
        const config = getDavConfig();
        const base = getRemoteDir();
        const handle = getCurrentUserHandle();
        setStatus('正在整包备份…');
        const response = await fetch('/api/users/backup', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ handle, selection: zipSelection() }),
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`整包备份接口失败：${response.status} ${text.slice(0, 200) || response.statusText}`);
        }
        const zipBlob = await response.blob();
        const sizeMB = (zipBlob.size / 1024 / 1024).toFixed(1);
        const now = new Date();
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
        const fileName = `${handle}-${stamp}.zip`;
        const remotePath = `${base}/data/${handle}/backups/${fileName}`;
        try {
            // 建目录和 PUT 放同一个 try 里：zip 已经打好了，上传环节任何一步失败都改下载到本地，
            // 别让备份白打了（v1.0.2 踩过：建目录先失败，兜底够不着）
            await ensureRemoteDir(config, `${base}/data/${handle}/backups`);
            await davFetch(config, remotePath, { method: 'PUT', body: zipBlob });
        } catch (putErr) {
            // 传不上去（常见：zip 太大，超过中间层的单次上传上限）就改下载到本地，别让备份白打了
            downloadBlob(zipBlob, fileName);
            const msg = `整包备份上传到网盘失败（${putErr?.message || putErr}），已改为下载到本地：${fileName}（${sizeMB} MB）。恢复时在酒馆设置里用备份恢复功能选这个 zip 导入。`;
            setStatus(msg);
            toastr.warning(msg, '云端同步');
            return;
        }
        const msg = `整包备份完成：${remotePath}（${sizeMB} MB）。恢复时在酒馆设置里用备份恢复功能选这个 zip 导入。`;
        setStatus(msg);
        toastr.success(msg, '云端同步');
    } catch (err) {
        console.error('[webdav-sync] 整包备份失败', err);
        const msg = `整包备份失败：${err?.message || err}`;
        setStatus(msg);
        toastr.error(msg, '云端同步');
    } finally {
        hideSyncProgressToast();
        isZipping = false;
    }
}

// ---- 界面 ----

function addMenuButton() {
    const container = document.getElementById('extensionsMenu');
    if (!container) {
        return;
    }
    // 注意：图标本身的 .extensionsMenuExtensionButton 是 pointer-events: none，
    // 点击事件必须挂在外层 list-group-item 上（gallery / caption 都是这个结构），
    // 直接给图标绑 click 永远点不了（2026-11-28 踩过）。
    if (!document.getElementById('webdav_sync_menu_button')) {
        const button = document.createElement('div');
        button.id = 'webdav_sync_menu_button';
        button.classList.add('list-group-item', 'flex-container', 'flexGap5');
        const icon = document.createElement('div');
        icon.classList.add('fa-solid', 'fa-cloud-arrow-up', 'extensionsMenuExtensionButton');
        const text = document.createElement('span');
        text.textContent = '云端同步';
        button.appendChild(icon);
        button.appendChild(text);
        button.title = '按设置里选的渠道和模式同步';
        button.addEventListener('click', () => runSync(getSettings().mode));
        container.appendChild(button);
    }
    if (!document.getElementById('webdav_zip_menu_button')) {
        const zipButton = document.createElement('div');
        zipButton.id = 'webdav_zip_menu_button';
        zipButton.classList.add('list-group-item', 'flex-container', 'flexGap5');
        const zipIcon = document.createElement('div');
        zipIcon.classList.add('fa-solid', 'fa-file-zipper', 'extensionsMenuExtensionButton');
        const zipText = document.createElement('span');
        zipText.textContent = '整包备份到网盘';
        zipButton.appendChild(zipIcon);
        zipButton.appendChild(zipText);
        zipButton.title = '整包备份：服务端打包全部数据成 zip 传到网盘';
        zipButton.addEventListener('click', runZipBackup);
        container.appendChild(zipButton);
    }
}

function bindSettings() {
    const settings = getSettings();
    function updateChannelVisibility() {
        const ch = $('#webdav_channel').val();
        $('#webdav_github_settings').toggle(ch === 'github');
        $('#webdav_webdav_settings').toggle(ch === 'webdav');
    }
    $('#webdav_server_url').val(settings.serverUrl);
    $('#webdav_username').val(settings.username);
    $('#webdav_password').val(settings.password);
    $('#webdav_remote_dir').val(settings.remoteDir);
    $('#webdav_channel').val(settings.channel || 'webdav');
    $('#webdav_github_repo').val(settings.githubRepo);
    $('#webdav_github_branch').val(settings.githubBranch);
    $('#webdav_github_token').val(settings.githubToken);
    $('#webdav_github_dir').val(settings.githubDir);
    updateChannelVisibility();
    $('#webdav_mode').val(settings.mode);
    $('#webdav_remote_account').val(settings.remoteAccount || '');
    $('#webdav_push_merge').prop('checked', !!settings.pushMerge);
    $('#webdav_pull_merge').prop('checked', !!settings.pullMerge);
    $('#webdav_sync_deletes').prop('checked', !!settings.syncDeletes);
    $('#webdav_scope_chats').prop('checked', !!settings.scope.chats);
    $('#webdav_scope_characters').prop('checked', !!settings.scope.characters);
    $('#webdav_scope_presets').prop('checked', !!settings.scope.presets);
    $('#webdav_scope_settings').prop('checked', !!settings.scope.settings);
    $('#webdav_scope_lorebooks').prop('checked', !!settings.scope.lorebooks);
    $('#webdav_scope_backgrounds').prop('checked', !!settings.scope.backgrounds);
    $('#webdav_scope_avatars').prop('checked', !!settings.scope.avatars);
    $('#webdav_scope_groups').prop('checked', !!settings.scope.groups);
    $('#webdav_auto_sync').prop('checked', !!settings.autoSync);
    $('#webdav_auto_interval').val(String(settings.autoInterval));
    $('#webdav_include_secrets_zip').prop('checked', !!settings.includeSecretsZip);
    if (settings.lastSyncAt) {
        setStatus(settings.lastSummary || `上次同步：${new Date(settings.lastSyncAt).toLocaleString()}。`);
    }

    $('#webdav_server_url').on('input', function () {
        settings.serverUrl = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_username').on('input', function () {
        settings.username = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_password').on('input', function () {
        settings.password = String($(this).val() || '');
        saveSettingsDebounced();
    });
    $('#webdav_remote_dir').on('input', function () {
        settings.remoteDir = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_channel').on('change', function () {
        settings.channel = String($(this).val());
        saveSettingsDebounced();
        updateChannelVisibility();
    });
    $('#webdav_github_repo').on('input', function () {
        settings.githubRepo = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_github_branch').on('input', function () {
        settings.githubBranch = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_github_token').on('input', function () {
        settings.githubToken = String($(this).val() || '');
        saveSettingsDebounced();
    });
    $('#webdav_github_dir').on('input', function () {
        settings.githubDir = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_remote_account').on('input', function () {
        settings.remoteAccount = String($(this).val() || '').trim();
        saveSettingsDebounced();
    });
    $('#webdav_mode').on('change', function () {
        settings.mode = String($(this).val());
        saveSettingsDebounced();
    });
    $('#webdav_push_merge').on('change', function () {
        settings.pushMerge = !!$(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#webdav_pull_merge').on('change', function () {
        settings.pullMerge = !!$(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#webdav_sync_deletes').on('change', function () {
      settings.syncDeletes = !!$(this).prop('checked');
      saveSettingsDebounced();
    });
    const scopeIds = {
        chats: '#webdav_scope_chats',
        characters: '#webdav_scope_characters',
        presets: '#webdav_scope_presets',
        settings: '#webdav_scope_settings',
        lorebooks: '#webdav_scope_lorebooks',
        backgrounds: '#webdav_scope_backgrounds',
        avatars: '#webdav_scope_avatars',
        groups: '#webdav_scope_groups',
    };
    for (const [key, selector] of Object.entries(scopeIds)) {
        $(selector).on('change', function () {
            settings.scope[key] = !!$(this).prop('checked');
            saveSettingsDebounced();
        });
    }
    $('#webdav_auto_sync').on('change', function () {
        settings.autoSync = !!$(this).prop('checked');
        saveSettingsDebounced();
        restartAutoSyncTimer();
    });
    $('#webdav_auto_interval').on('change', function () {
        settings.autoInterval = Number($(this).val()) || 360;
        saveSettingsDebounced();
        restartAutoSyncTimer();
    });
    $('#webdav_include_secrets_zip').on('change', function () {
        settings.includeSecretsZip = !!$(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#webdav_btn_test').on('click', async () => {
        const btn = $('#webdav_btn_test');
        btn.prop('disabled', true);
        setStatus('正在测试连接…'); // 先给一句可见反馈，不然慢网络下按钮灰着、半天没动静
        try {
            const msg = await testConnection();
            setStatus(msg);
            toastr.success(msg, '云端同步');
        } catch (err) {
            const msg = `连接失败：${err?.message || err}`;
            setStatus(msg);
            toastr.error(msg, '云端同步');
        } finally {
            btn.prop('disabled', false);
        }
    });
    $('#webdav_btn_sync').on('click', () => runSync(getSettings().mode));
    $('#webdav_btn_zip').on('click', runZipBackup);
}

function restartAutoSyncTimer() {
    if (autoSyncTimer) {
        clearInterval(autoSyncTimer);
        autoSyncTimer = null;
    }
    const settings = getSettings();
    if (!settings.autoSync || !settings.autoInterval) {
        return;
    }
    autoSyncTimer = setInterval(() => {
        if (document.hidden || isSyncing) {
            return;
        }
        runSync(getSettings().mode);
    }, settings.autoInterval * 60 * 1000);
}

export async function init() {
    getSettings();
    const settingsHtml = await renderExtensionTemplateAsync(getExtensionPath(), 'settings');
    $('#extensions_settings').append(settingsHtml);
    bindSettings();
    addMenuButton();
    restartAutoSyncTimer();
}
