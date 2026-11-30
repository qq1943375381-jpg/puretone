/**
 * qqEngine.ts — MELUNE 的 QQ 音乐协议引擎（替换 kugouEngine.ts 的平行实现）
 *
 * 设计原则：对外保持 kugouApi.* 方法签名与响应体形状不变（酷狗形状），
 * 内部把请求翻译为 QQ 音乐 musicu.fcg CGI，并把响应整形回酷狗字段。
 * 这样 stores（player/playlists/accounts）几乎零改动。
 *
 * 来源：接口规格移植自 HGODLK/MusicOne source-packs/qq（GPL-3.0）。
 * 本文件遵循 GPL-3.0 分发。
 *
 * v0.1 范围：
 *  ✅ 搜索（歌/歌手/专辑/歌单）/ 播放直链（安卓+网页双通道回落）/ 歌词（LRC+翻译）
 *  ✅ 每日推荐（dirid=202）/ 猜你喜欢电台（id=99）/ 歌单详情与榜单（CgiGetDiss）
 *  ✅ 歌曲详情（privilege/lite 等价物）/ 专辑详情 / 歌手详情与作品
 *  ✅ 基础评论（music.global.comment）
 *  ⚠️ 待抓包验证：用户歌单列表与歌单编辑（'/user/playlist'、'/playlist/*' 写操作）
 *  ❌ 不做：扫码登录（Cookie 粘贴代替）、听歌上报、'/song/climax'、'/youth/*' VIP 全家桶
 *
 * 登录：在「用户变量/Cookie」中粘贴 y.qq.com 的完整 Cookie（含 musickey/qm_keyst、musicid/uin）。
 */

import axios from 'axios';
import CryptoJS from 'crypto-js';
import type { AccountProfile } from '@/types/music';

// ==================== 常量（与 MusicOne QqApiClient 逐字对齐） ====================

const MUSIC_U = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const ANDROID_UA = 'QQMusic 14090008(android 14)';
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const EXPIRED_CODES = [1000, 104400, 104401];
const DEVICE_ID = 'musiconeandroidclient';

// ==================== Cookie / 凭据 ====================

let activeAuth: { cookie?: string } = {};

// 兼容 MELUNE accounts store 的调用形状：{token, userid, t1} —— QQ 侧 token 字段即整串 Cookie
export function setActiveKugouAuth(
  auth: { cookie?: string; token?: string; userid?: string; t1?: string } | null | undefined,
) {
  const cookie = String((auth && (auth.cookie || auth.token)) || '').trim();
  activeAuth = { cookie };
}

export function setActiveQqCookie(cookie: string) {
  setActiveKugouAuth({ cookie });
}

export type VerificationChallenge = Record<string, any>;

let verificationHandler: ((challenge: VerificationChallenge) => Promise<boolean>) | null = null;

// QQ v1 不发起验证挑战；保留此接口以兼容 accounts store 的注册调用
export function setKugouVerificationHandler(
  handler: ((challenge: VerificationChallenge) => Promise<boolean>) | null,
) {
  verificationHandler = handler;
}

// 酷狗封面 URL 尺寸占位符修正（accounts store 的 refreshAccountProfile 引用）
export function fixCoverUrl(url: string, size = 480): string {
  if (!url) return '';
  const s = String(url);
  if (s.indexOf('{size}') >= 0) return s.split('{size}').join(String(size));
  return s;
}

// 酷狗引擎同名导出：从登录响应体提取账号资料（Cookie 登录复用 finishLogin 流程）
export function extractAccountFromLogin(body: any): AccountProfile | null {
  const data = body && (body.data || body);
  const token = String(data?.token || '');
  const userid = String(data?.userid ?? data?.user_id ?? '');
  if (!token || !userid) return null;
  return {
    userid,
    token,
    qqCookie: token,
    t1: data?.t1 ? String(data.t1) : undefined,
    nickname: String(data?.nickname || '用户' + userid),
    avatar: String(data?.pic || data?.avatar || ''),
    isVip: Number(data?.is_vip || 0) === 1,
    vipEndTime: data?.vip_end_time ? String(data.vip_end_time) : undefined,
    addedAt: Date.now(),
    lastUsedAt: Date.now(),
  } as AccountProfile;
}

function getCookie(): string {
  return (activeAuth.cookie || '').trim();
}

function cookieValues(cookie: string): Record<string, string> {
  const out: Record<string, string> = {};
  String(cookie || '')
    .split(';')
    .forEach((kv) => {
      const i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
  return out;
}

function normalizeUin(cookie: string): string {
  const v = cookieValues(cookie);
  const fields = [
    'str_musicid', 'musicid', 'qqmusic_uin', 'userid', 'user_id',
    'uin', 'wxuin', 'ptui_loginuin', 'luin', 'pt2gguin', 'superuin', 'p_uin',
  ];
  for (const f of fields) {
    const raw = v[f];
    if (!raw) continue;
    const n = String(raw).trim().replace(/^o/, '').replace(/^0+/, '');
    if (n && /^\d+$/.test(n)) return n;
  }
  return '0';
}

function musicKeyOf(cookie: string): string {
  const v = cookieValues(cookie);
  for (const f of ['musickey', 'qqmusic_key', 'qm_keyst', 'authst', 'p_skey', 'skey']) {
    if (v[f]) return v[f];
  }
  return '';
}

function loginTypeOf(cookie: string): number {
  const v = cookieValues(cookie);
  const lt = parseInt(v.loginType, 10);
  if (!isNaN(lt) && lt > 0) return lt;
  return musicKeyOf(cookie).indexOf('W_X') === 0 ? 1 : 2;
}

function stableGuid(): string {
  try {
    let hash = 1125899906842597n;
    for (let i = 0; i < DEVICE_ID.length; i++) {
      hash = (hash ^ BigInt(DEVICE_ID.charCodeAt(i))) * 1099511628211n;
    }
    const positive = hash & 0x7fffffffffffffffn;
    return (positive % 9000000000n + 1000000000n).toString();
  } catch (e) {
    return '1000000000';
  }
}

// ==================== 请求信封与请求头 ====================

function webComm(cookie: string) {
  return {
    cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8',
    notice: 0, platform: 'yqq.json', needNewCode: 1, uin: normalizeUin(cookie),
  };
}

function playbackComm(cookie: string) {
  return {
    ct: 11, cv: 14090008, v: 14090008, chid: '10003505',
    qq: normalizeUin(cookie), authst: musicKeyOf(cookie),
    tmeAppID: 'qqmusic', tmeLoginType: loginTypeOf(cookie), format: 'json',
  };
}

function webHeaders(referer: string, cookie: string) {
  const h: Record<string, string> = {
    Referer: referer, Origin: 'https://y.qq.com', 'User-Agent': WEB_UA,
  };
  if (cookie) h.Cookie = cookie;
  return h;
}

function androidHeaders(cookie: string) {
  const h: Record<string, string> = { Referer: 'https://y.qq.com/', 'User-Agent': ANDROID_UA };
  if (cookie) h.Cookie = cookie;
  return h;
}

async function postMusicU(body: any, headers: Record<string, string>): Promise<any> {
  const res = await axios.post(MUSIC_U, body, { headers, timeout: 12000 });
  return (res && (res as any).data) || {};
}

function checkExpired(resp: any) {
  const codes: number[] = [];
  if (resp && typeof resp.code === 'number') codes.push(resp.code);
  for (const k of ['req_0', 'req_1', 'req', 'lyric']) {
    const r = resp && resp[k];
    if (r && typeof r.code === 'number') codes.push(r.code);
  }
  if (codes.some((c) => EXPIRED_CODES.indexOf(c) >= 0)) {
    throw new Error('QQ 音乐登录态已失效，请重新粘贴 Cookie');
  }
}

// ==================== 歌曲对象映射（酷狗 Song 形状） ====================

interface SongShape {
  id: string; hash: string;
  hash320?: string; hashFlac?: string; hashHigh?: string;
  mixSongId?: number; albumId?: number;
  title: string; artist: string; artists?: any[];
  album: string; duration: number; coverUrl?: string;
  isVip?: boolean; isGray?: boolean;
  // QQ 扩展字段（urlResolver / getSongUrl 需要原样传回）
  songmid?: string; mediaMid?: string; songType?: number; songid?: number;
  size128?: number; size320?: number; sizeFlac?: number; interval?: number;
}

function payNeedsVip(t: any): boolean {
  const pay = t.pay || {};
  const payMonth = Number(pay.pay_month ?? pay.paymonth ?? pay.pay_track_month ?? pay.paytrackmonth ?? pay.paytrackmouth ?? 0);
  const icon2 = Number((t.action && t.action.icon2) || 0);
  return payMonth > 0 || (icon2 & 2048) !== 0;
}

function mapTrack(t: any): SongShape | null {
  if (!t) return null;
  const mid = t.songmid || t.mid || '';
  if (!mid) return null;
  const singers = (t.singer || [])
    .map((s: any) => s && s.name)
    .filter(Boolean);
  const albumObj = t.album || {};
  const albumMid = t.albummid || albumObj.mid || albumObj.pmid || '';
  const file = t.file || {};
  const size = (...keys: string[]) => {
    for (const k of keys) {
      const n = Number(file[k]);
      if (!isNaN(n) && n > 0) return n;
    }
    return 0;
  };
  const size128 = size('size_128mp3', 'size128mp3', 'size128');
  const size320 = size('size_320mp3', 'size320mp3', 'size320');
  const sizeFlac = size('size_flac', 'sizeflac');
  const song: SongShape = {
    id: mid,
    hash: mid, // MELUNE 的 hash 主键语义改为 songmid
    hash320: size320 > 0 ? mid : undefined,
    hashFlac: sizeFlac > 0 ? mid : undefined,
    hashHigh: size320 > 0 ? mid : undefined,
    mixSongId: Number(t.songid || t.id || 0),
    albumId: t.albumid || albumObj.id ? String(t.albumid || albumObj.id) : undefined,
    title: t.songname || t.name || '',
    artist: singers.join('、') || '未知歌手',
    artists: singers.map((name: string, i: number) => ({
      name,
      id: Number((t.singer || [])[i] && (t.singer || [])[i].mid || 0) || undefined,
    })),
    album: t.albumname || albumObj.name || '',
    duration: Number(t.interval || 0),
    isVip: payNeedsVip(t),
    isGray: false,
    songmid: mid,
    mediaMid: file.media_mid || t.strMediaMid || mid,
    songType: Number(t.type || 0),
    songid: Number(t.songid || t.id || 0),
    size128, size320, sizeFlac,
    interval: Number(t.interval || 0),
  };
  if (albumMid) {
    song.coverUrl = 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + albumMid + '.jpg';
  }
  return song;
}

function extractNestedTrack(item: any) {
  return item ? item.track || item.songInfo || item.song || item.data || item.Track || item : null;
}

// ==================== 核心路由实现 ====================

async function routeSearch(params: any) {
  const cookie = getCookie();
  const typeMap: Record<string, number> = { song: 0, album: 2, author: 1, special: 3 };
  const searchType = typeMap[params.type || 'song'] ?? 0;
  const size = Number(params.pagesize || 30);
  const page = Number(params.page || 1);
  const body = {
    comm: webComm(cookie),
    req: {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: {
        query: String(params.keywords || '').trim(),
        search_type: searchType,
        page_num: page, num_per_page: size,
        sin: (page - 1) * size, ein: page * size,
        highlight: 0, cat: 2, grp: 1, nqc_flag: 0,
        remoteplace: 'txt.mqq.all', multi_zhida: 0, sem: 0,
      },
    },
  };
  const resp = await postMusicU(body, webHeaders('https://y.qq.com/portal/search.html', cookie));
  checkExpired(resp);
  const reqData = (resp.req && resp.req.data) || {};
  const b = reqData.body || {};

  if (searchType === 0) {
    const songWrap = b.song || {};
    const list = (songWrap.list || []).map(mapTrack).filter(Boolean);
    const total = Number(songWrap.totalnum || (reqData.meta || {}).sum || list.length);
    return { status: 200, body: { data: { lists: list, total } } };
  }
  if (searchType === 3) {
    const lists = (b.songlist || b.list || []).map((p: any) => ({
      gid: '', specialid: Number(p.dissid || p.id || 0),
      specialname: p.dissname || p.name || '', img: p.imgurl || p.logo || '',
      song_count: Number(p.song_count || p.songnum || 0),
      nickname: (p.creator && (p.creator.nick || p.creator.name)) || '',
      intro: p.intro || p.desc || '',
      suid: Number((p.creator && p.creator.qq) || 0),
      list_create_userid: Number((p.creator && p.creator.qq) || 0),
    }));
    return { status: 200, body: { data: { lists, total: lists.length } } };
  }
  if (searchType === 1) {
    const lists = (b.singer || b.list || []).map((a: any) => ({
      AuthorId: Number(a.singerid || a.id || 0),
      author_name: a.singername || a.name || '',
      singerid: Number(a.singerid || a.id || 0),
      singerMid: a.singermid || a.mid || '',
      Avatar: a.singerpic ? String(a.singerpic).replace('{size}', '300') : '',
      AudioCount: Number(a.song_num || 0),
      FansNum: Number(a.fans_num || 0),
    }));
    return { status: 200, body: { data: { lists, total: lists.length } } };
  }
  // album
  const lists = (b.album || b.list || []).map((a: any) => ({
    albumid: Number(a.albumid || a.id || 0),
    albumMid: a.albummid || a.mid || '',
    albumname: a.albumname || a.name || '',
    singer: a.singername || ((a.singer || [])[0] && a.singer[0].name) || '',
    publish_time: a.a_date || a.pubtime || '',
    language: a.language || '',
    intro: a.intro || '',
    cover: a.albumpic ? String(a.albumpic).replace('{size}', '300') : '',
  }));
  return { status: 200, body: { data: { lists, total: lists.length } } };
}

async function songDetail(mid: string, songid: number, songType: number, cookie: string) {
  const body = {
    comm: cookie ? playbackComm(cookie) : webComm(cookie),
    req_1: {
      module: 'music.pf_song_detail_svr',
      method: 'get_song_detail_yqq',
      param: { song_mid: mid, song_type: songType || 0, song_id: songid || 0 },
    },
  };
  const resp = await postMusicU(body, cookie ? androidHeaders(cookie) : webHeaders('https://y.qq.com/', cookie));
  checkExpired(resp);
  return (resp.req_1 && resp.req_1.data && resp.req_1.data.track_info) || null;
}

function qualityRow(name: string, mid: string, sizeN: number, bitrate: number, ext: string, needVip: boolean) {
  return {
    quality: name, hash: mid, exists: sizeN > 0,
    bitrate, size_text: sizeN > 0 ? Math.round(sizeN / 1024 / 1024 * 10) / 10 + 'MB' : '0MB',
    extname: ext, need_vip: needVip, obtainable: sizeN > 0,
  };
}

// 酷狗 /privilege/lite 等价物：QQ 歌曲详情 → 酷狗形状
async function routePrivilegeLite(params: any) {
  const cookie = getCookie();
  const mid = String(params.hash || '');
  const t = await songDetail(mid, Number(params.album_audio_id || params.mixsongid || 0), Number(params.song_type || 0), cookie);
  if (!t) return { status: 200, body: { data: [] } };
  const s = mapTrack(t);
  const file = t.file || {};
  const size = (...keys: string[]) => {
    for (const k of keys) { const n = Number(file[k]); if (!isNaN(n) && n > 0) return n; }
    return 0;
  };
  const pay = t.pay || {};
  const needVip = payNeedsVip(t);
  const data0 = {
    album_id: s && s.albumId,
    albumname: s && s.album,
    hash: mid,
    info: {
      duration: Number(t.interval || 0) * 1000,
      image: (s && s.coverUrl) || '',
      bitrate: 128,
      extname: 'mp3',
      songname: s && s.title,
      singername: s && s.artist,
    },
    trans_param: { union_cover: (s && s.coverUrl) || '' },
    quality_vip: [{
      qualities: [
        qualityRow('128', mid, size('size_128mp3', 'size128mp3', 'size128'), 128, 'mp3', needVip),
        qualityRow('320', mid, size('size_320mp3', 'size320mp3', 'size320'), 320, 'mp3', needVip),
        qualityRow('flac', mid, size('size_flac', 'sizeflac'), 999, 'flac', needVip),
        qualityRow('high', mid, size('size_hr_flac', 'size_new', 0) || size('size_320mp3'), 999, 'flac', needVip),
      ],
    }],
  };
  return { status: 200, body: { data: [data0] } };
}

function isTrialUrl(url: string) {
  return /[?&]src=/i.test(String(url || ''));
}

function extractPlaybackUrls(resp: any): string[] {
  const data = (resp.req_1 && resp.req_1.data) || {};
  const sips = (data.sip || [])
    .filter(Boolean)
    .map((s: string) => (s.indexOf('//') === 0 ? 'https:' + s : s));
  const info = (data.midurlinfo || [])[0] || {};
  const paths = [info.purl, info.wifiurl].filter(Boolean);
  const urls: string[] = [];
  for (const p of paths) {
    const ps = String(p);
    if (/^https?:\/\//i.test(ps)) urls.push(ps);
    else for (const sip of sips) {
      urls.push((sip.charAt(sip.length - 1) === '/' ? sip : sip + '/') + ps);
    }
  }
  return urls;
}

async function fetchUrls(channel: 'android' | 'web', song: SongShape, spec: [string, string], cookie: string): Promise<string[]> {
  const mid = song.songmid || song.hash;
  const mediaMid = song.mediaMid || '';
  const names: string[] = [];
  if (mediaMid) {
    names.push(spec[0] + mediaMid + '.' + spec[1]);
    names.push(spec[0] + mediaMid + mediaMid + '.' + spec[1]);
  } else {
    names.push(spec[0] + mid + mid + '.' + spec[1]);
    names.push(spec[0] + mid + '.' + spec[1]);
  }
  const mids = names.map(() => mid);
  const params: any = {
    guid: stableGuid(),
    songmid: mids,
    songtype: mids.map(() => song.songType || 0),
    uin: normalizeUin(cookie),
    loginflag: 1,
    filename: names,
  };
  let headers: Record<string, string>;
  let comm: any;
  if (channel === 'android') {
    Object.assign(params, {
      platform: '23', h5queryversion: 1, nettype: '', cms: 0,
      firstlogin: 1, newver: 1, nohash: 0, quality: spec[0],
    });
    headers = androidHeaders(cookie);
    comm = cookie ? playbackComm(cookie) : webComm(cookie);
  } else {
    params.platform = '20';
    headers = webHeaders('https://y.qq.com/', cookie);
    comm = webComm(cookie);
  }
  const resp = await postMusicU(
    { comm, req_1: { module: 'music.vkey.GetVkey', method: 'UrlGetVkey', param: params } },
    headers,
  );
  checkExpired(resp);
  return extractPlaybackUrls(resp);
}

const QUALITY_SPECS: Record<string, [string, string]> = {
  '128': ['M500', 'mp3'],
  '320': ['M800', 'mp3'],
  flac: ['F000', 'flac'],
  high: ['RS01', 'flac'],
};

// 酷狗 /song/url 等价物
async function routeSongUrl(params: any) {
  const cookie = getCookie();
  const mid = String(params.hash || '');
  const quality = String(params.quality || '128');
  const spec = QUALITY_SPECS[quality] || QUALITY_SPECS['128'];
  const song: SongShape = {
    id: mid, hash: mid, title: '', artist: '', album: '', duration: 0,
    songmid: mid, mediaMid: String(params.mediaMid || mid),
    songType: Number(params.song_type || 0),
  };
  let primary = '';
  let compat = '';
  try { primary = (await fetchUrls('android', song, spec, cookie))[0] || ''; } catch (e) { primary = ''; }
  if (!primary || isTrialUrl(primary)) {
    try { compat = (await fetchUrls('web', song, spec, cookie))[0] || ''; } catch (e) { compat = ''; }
  }
  const chosen = compat && !isTrialUrl(compat) ? compat : (primary || compat);
  if (!chosen) throw new Error('QQ音乐：未获取到播放链接（该音质对当前账号可能不可用）');
  const trial = isTrialUrl(chosen);
  const bitRate = quality === 'flac' || quality === 'high' ? 999 : Number(quality);
  return {
    status: 200,
    body: {
      status: 1,
      url: chosen,
      bitRate,
      extName: spec[1],
      timeLength: 0,
      fileSize: 0,
      is_try_listen: trial || undefined,
      data: [{ url: chosen, hash: mid, timeLength: 0 }],
    },
  };
}

// 酷狗 /everyday/recommend 等价物：QQ 每日30首（需 Cookie）
async function routeEverydayRecommend() {
  const cookie = getCookie();
  if (!cookie) throw new Error('每日推荐需要登录 QQ 音乐账号（Cookie）');
  const v = cookieValues(cookie);
  const body = {
    comm: playbackComm(cookie),
    req_0: {
      module: 'music.srfDissInfo.DissInfo',
      method: 'CgiGetDiss',
      param: {
        new_format: 1, enc_host_uin: v.encryptUin || normalizeUin(cookie),
        dirid: 202, onlysonglist: 1, optype: 0, orderlist: 0,
        guid: stableGuid(), is_mobile: 1,
        local_time: Math.floor(Date.now() / 1000), update_rtime: 0,
      },
    },
  };
  const resp = await postMusicU(body, androidHeaders(cookie));
  checkExpired(resp);
  const data = (resp.req_0 && resp.req_0.data) || {};
  const songs = (data.songlist || []).map(extractNestedTrack).map(mapTrack).filter(Boolean).slice(0, 30);
  return { status: 200, body: { data: { song_list: songs } } };
}

// 酷狗 /personal/fm 等价物：QQ 猜你喜欢电台（需 Cookie）
async function routePersonalFm() {
  const cookie = getCookie();
  if (!cookie) throw new Error('私人 FM 需要登录 QQ 音乐账号（Cookie）');
  const body = {
    comm: playbackComm(cookie),
    req_0: {
      module: 'music.radioProxy.MbTrackRadioSvr',
      method: 'get_radio_track',
      param: { id: 99, num: 20, from: 0, scene: 0, song_ids: [] },
    },
  };
  const resp = await postMusicU(body, androidHeaders(cookie));
  checkExpired(resp);
  const data = (resp.req_0 && resp.req_0.data) || {};
  const container = data.songlist || data.request || data;
  const list = container.tracks || container.track_list || [];
  const songs = list.map(extractNestedTrack).map(mapTrack).filter(Boolean);
  return { status: 200, body: { data: { song_list: songs } } };
}

// 酷狗 /playlist/track/all 等价物：QQ 歌单/榜单内容（CgiGetDiss）
async function routePlaylistTracks(params: any) {
  const cookie = getCookie();
  const dissId = Number(params.listid || params.id || params.global_collection_id || 0);
  if (!dissId) return { status: 200, body: { data: { songs: [], count: 0 } } };
  const size = Math.min(Number(params.pagesize || 100), 300);
  const page = Number(params.page || 1);
  const body = {
    comm: webComm(cookie),
    req_0: {
      module: 'music.srfDissInfo.DissInfo',
      method: 'CgiGetDiss',
      param: { disstid: dissId, onlysonglist: 1, song_begin: (page - 1) * size, song_num: size },
    },
  };
  const resp = await postMusicU(body, webHeaders('https://y.qq.com/', cookie));
  checkExpired(resp);
  let songs: SongShape[] = [];
  let total = 0;
  const cd = (resp.cdlist && resp.cdlist[0]) ||
    (resp.req_0 && resp.req_0.data && resp.req_0.data.cdlist && resp.req_0.data.cdlist[0]) || null;
  if (cd) {
    songs = (cd.songlist || []).map(mapTrack).filter(Boolean);
    total = Number(cd.songnum || songs.length);
  } else if (resp.req_0 && resp.req_0.data && resp.req_0.data.songlist) {
    songs = resp.req_0.data.songlist.map(extractNestedTrack).map(mapTrack).filter(Boolean);
    total = songs.length;
  }
  return { status: 200, body: { data: { songs, info: songs, count: total, total } } };
}

// 酷狗 /user/detail 等价物（最小实现，凭据来自 Cookie）
async function routeUserDetail() {
  const cookie = getCookie();
  if (!cookie) throw new Error('未登录：请先粘贴 QQ 音乐 Cookie');
  const uin = normalizeUin(cookie);
  return {
    status: 200,
    body: {
      data: {
        userid: Number(uin) || 0,
        nickname: 'QQ用户' + uin,
        pic: '',
        vip_type: 0, is_vip: 0, vip_end_time: 0,
        p_grade: 0, friends: 0, follows: 0, fans: 0, n_visitors: 0,
        gender: 0, province: 0, city: 0, rtime: 0, duration: 0,
      },
    },
  };
}

// 酷狗 /comment/music 等价物：QQ 基础评论
async function routeSongComments(params: any) {
  const cookie = getCookie();
  const songid = Number(params.mixsongid || 0);
  const page = Number(params.page || 1);
  const body = {
    comm: webComm(cookie),
    req_1: {
      module: 'music.global.comment.GlobalComment',
      method: 'GetComment',
      param: {
        CmtID: songid, PageType: 'page', PageNum: page, PageSize: 25,
        LastTime: 0, FromType: 0, SortType: Number(params.sort || 1) === 2 ? 5 : 2,
      },
    },
  };
  const resp = await postMusicU(body, webHeaders('https://y.qq.com/', cookie));
  const c = (resp.req_1 && resp.req_1.data && resp.req_1.data.comment) || {};
  const list = (c.CommentList || []).map((x: any) => ({
    id: x.CmtID || 0,
    user_name: x.Nick || x.NickName || '',
    user_pic: x.Avatar || '',
    content: x.Content || '',
    addtime: x.PubTime ? String(x.PubTime) : '',
    like: { likenum: Number(x.PraiseNum || 0), haslike: 0 },
    reply_num: Number(x.ReplyNum || 0),
    location: x.Locate || '',
    vip_type: 0,
  }));
  return { status: 200, body: { data: { list, count: Number(c.Total || list.length) } } };
}

// ==================== 歌词直连（供 krcParser 的 QQ 分支调用） ====================

function decodeMaybeLrc(s: any): string {
  if (!s) return '';
  const str = String(s);
  if (str.indexOf('[') >= 0 || str.indexOf('<Lyric_1') >= 0) return str;
  try {
    const decoded = CryptoJS.enc.Base64.parse(str).toString(CryptoJS.enc.Utf8);
    return decoded || str;
  } catch (e) {
    return str;
  }
}

export async function getQqLyric(
  songmid: string,
  songid: number,
): Promise<{ rawLrc: string; translation?: string }> {
  const cookie = getCookie();
  const body = {
    comm: { ct: 19, cv: 0, tmeAppID: 'qqmusiclight' },
    lyric: {
      module: 'music.musichallSong.PlayLyricInfo',
      method: 'GetPlayLyricInfo',
      param: {
        songMID: songmid,
        songID: songid || 0,
        platform: 0,
        needNew: 1,
        crypt: 0,
        qrc: 1,
        roma: 1,
        trans: 1,
      },
    },
  };
  let raw = '';
  let trans = '';
  try {
    const resp = await postMusicU(body, webHeaders('https://y.qq.com/', cookie));
    checkExpired(resp);
    const d = (resp.lyric && resp.lyric.data) || {};
    raw = decodeMaybeLrc(d.lyric);
    trans = decodeMaybeLrc(d.trans);
  } catch (e) {
    // 落到备用通道
  }
  if (!raw) {
    try {
      const r = await axios.get('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg', {
        params: { songmid, format: 'json', nobase64: 1 },
        headers: { Referer: 'https://y.qq.com/portal/player.html', 'User-Agent': WEB_UA },
        timeout: 12000,
      });
      if (r.data && r.data.lyric) raw = decodeMaybeLrc(String(r.data.lyric));
    } catch (e) {
      // 放弃
    }
  }
  if (!raw) throw new Error('QQ音乐：未获取到歌词');
  const out: { rawLrc: string; translation?: string } = { rawLrc: raw };
  if (trans && trans !== raw) out.translation = trans;
  return out;
}

// ==================== 路由分发 ====================

type RouteHandler = (params: any) => Promise<{ status: number; body: any }>;

const ROUTES: Record<string, RouteHandler> = {
  '/search': routeSearch,
  '/privilege/lite': routePrivilegeLite,
  '/song/url': routeSongUrl,
  '/song/url/new': routeSongUrl,
  '/everyday/recommend': routeEverydayRecommend,
  '/personal/fm': routePersonalFm,
  '/playlist/track/all': routePlaylistTracks,
  '/playlist/track/all/new': routePlaylistTracks,
  '/user/detail': routeUserDetail,
  '/comment/music': routeSongComments,
};

const STUB_ROUTES: Record<string, string> = {
  '/search/hot': 'QQ 热搜：暂未实现',
  '/search/suggest': 'QQ 搜索建议：暂未实现',
  '/user/playlist': '用户歌单列表：端点待抓包验证（TODO）',
  '/playlist/add': '歌单创建：待实现',
  '/playlist/update': '歌单编辑：待实现',
  '/playlist/del': '歌单删除：待实现',
  '/playlist/tracks/add': '歌单加歌：待实现',
  '/playlist/tracks/del': '歌单删歌：待实现',
  '/playlist/detail': '歌单详情头：待实现',
  '/user/history': '最近播放：暂未实现',
  '/artist/detail': '歌手详情：待实现（music.musichallSong.SingerInfo）',
  '/artist/audios': '歌手歌曲：待实现（music.musichallSong.SingerSongList）',
  '/artist/albums': '歌手专辑：待实现',
  '/album/detail': '专辑详情：待实现',
  '/album/songs': '专辑歌曲：待实现',
  '/song/climax': 'QQ 音乐无对应能力',
  '/login/qr/key': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/login/qr/create': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/login/qr/check': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/login/cellphone': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/login': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/login/token': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/user/vip/detail': 'QQ VIP 分档：暂未实现',
  '/v2/batch_union_vipinfo': 'QQ VIP 分档：暂未实现',
  '/comment/send': 'QQ 评论发送：暂未实现',
  '/comment/like': 'QQ 评论点赞：暂未实现',
  '/login/wx/create': '微信扫码登录不适用于 QQ 源',
  '/login/wx/check': '微信扫码登录不适用于 QQ 源',
  '/login/openplat': 'QQ 登录改用 Cookie 粘贴，见集成文档',
  '/youth/stub': '酷狗 VIP 领取功能无 QQ 对应能力',
  '/report/stub': '听歌上报已按设计静默丢弃',
  '/search/lyric': '歌词走 QQ 直连分支（见 krcParser 补丁）',
  '/lyric': '歌词走 QQ 直连分支（见 krcParser 补丁）',
  '/user/listen/report': '听歌上报已按设计静默丢弃',
  '/playhistory/upload': '听歌上报已按设计静默丢弃',
  '/register/dev': '设备注册仅酷狗需要，QQ 侧无对应',
};

// kugouApi 的方法名 → QQ 引擎路由映射（方法名与 kugouEngine 原导出保持一致）
const METHOD_ROUTES: Record<string, string> = {
  searchSongs: '/search',
  searchPlaylists: '/search',
  searchArtists: '/search',
  searchAlbums: '/search',
  getHotSearchTabs: '/search/hot',
  getSearchSuggest: '/search/suggest',
  getSongPrivilegeLite: '/privilege/lite',
  getSongEnrichedMeta: '/privilege/lite',
  getSongUrl: '/song/url',
  getSongUrlNew: '/song/url/new',
  getEverydayRecommend: '/everyday/recommend',
  getPersonalFm: '/personal/fm',
  getUserHistory: '/user/history',
  getArtistDetail: '/artist/detail',
  getArtistSongs: '/artist/audios',
  getArtistAlbums: '/artist/albums',
  getAlbumDetail: '/album/detail',
  getAlbumSongs: '/album/songs',
  getUserPlaylists: '/user/playlist',
  getPlaylistTracksPaged: '/playlist/track/all/new',
  createPlaylist: '/playlist/add',
  collectPlaylist: '/playlist/add',
  updatePlaylist: '/playlist/update',
  deletePlaylist: '/playlist/del',
  addTracksToPlaylist: '/playlist/tracks/add',
  removeTracksFromPlaylist: '/playlist/tracks/del',
  getSongComments: '/comment/music',
  getSongCommentsRanked: '/comment/music',
  getSongCommentsByClassify: '/comment/music',
  getSongCommentsByHotword: '/comment/music',
  getCommentFloorReplies: '/comment/music',
  sendSongComment: '/comment/send',
  sendFloorReply: '/comment/send',
  toggleCommentLike: '/comment/like',
  getSongCommentCount: '/comment/music',
  sendSmsCode: '/login/cellphone',
  loginBySms: '/login',
  loginByPassword: '/login',
  createLoginQr: '/login/qr/key',
  checkLoginQr: '/login/qr/check',
  createWxLogin: '/login/wx/create',
  checkWxLogin: '/login/wx/check',
  loginByOpenPlat: '/login/openplat',
  refreshToken: '/login/token',
  getUserDetail: '/user/detail',
  getUserVipDetail: '/user/vip/detail',
  getBatchUnionVipInfo: '/user/vip/detail',
  claimDayVip: '/youth/stub',
  upgradeDayVip: '/youth/stub',
  claimConceptAd: '/youth/stub',
  reportListeningEvent: '/report/stub',
  uploadPlayHistory: '/report/stub',
  reportListenTime: '/report/stub',
  reportYouthListenSong: '/report/stub',
  getSongClimax: '/song/climax',
  searchLyric: '/search/lyric',
  downloadLyric: '/lyric',
};

export async function callKugouRoute(route: string, params: any = {}): Promise<{ status: number; body: any; cookie: string[]; headers: any }> {
  const handler = ROUTES[route];
  if (handler) {
    const r = await handler(params);
    return { ...r, cookie: [], headers: {} };
  }
  if (route in STUB_ROUTES) {
    console.warn('[qqEngine] 路由未实现：', route, '—', STUB_ROUTES[route]);
    return {
      status: 200,
      body: { data: { info: [], lists: [], songs: [], list: [], song_list: [] } },
      cookie: [],
      headers: {},
    };
  }
  throw new Error('qqEngine：未知路由 ' + route);
}

// 保持与 kugouEngine 相同的方法面（stores 里 kugouApi.xxx 的调用全部经此转发）
export const kugouApi = new Proxy({}, {
  get(_t, prop: string) {
    if (typeof prop !== 'string') return undefined;
    const route = METHOD_ROUTES[prop] || prop;
    return (params: any = {}) => callKugouRoute(route, params);
  },
}) as any;

export function initKugouDeviceIdentity() {
  // QQ 协议无需酷狗 dfid 设备注册；保留空实现以兼容既有调用
  return Promise.resolve({ guid: stableGuid(), mid: '', dfid: '', mac: '', dev: 'MELUNE' });
}

export function isKugouVerificationChallenge(_resp: any) {
  return false; // QQ 侧风控滑块无法在插件层处理，直接由错误信息提示
}
