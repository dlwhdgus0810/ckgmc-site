#!/usr/bin/env node
/**
 * 영상 설교 글을 설교 시리즈에 자동으로 넣습니다.
 *
 *   npm run sync:series              # 바꾼 시리즈 파일을 저장
 *   npm run sync:series -- --dry     # 무엇을 바꿀지만 출력 (파일은 그대로)
 *   npm run sync:series -- --create  # 맞는 시리즈가 없으면 새로 만들기 (Actions 탭에서는 create_series)
 *
 * 영상 설교 글(src/content/posts/sermons) 본문은 유튜브 영상 설명을 그대로 옮긴 것입니다.
 * 설명 안에 "📚 시리즈: 작은 순종의 무게" 같은 줄이 있으면, 이름이 맞는 설교 시리즈(src/content/series)의
 * 에피소드에 그 영상을 추가합니다. 줄이 없거나 맞는 시리즈가 없으면 아무것도 하지 않습니다.
 *
 * - 시리즈 찾기: 시리즈 제목에 그 이름이 들어 있으면 같은 시리즈로 봅니다 (띄어쓰기·따옴표·괄호 무시).
 *   주일·금요 시리즈는 따로라서, 영상 제목(주일예배/금요성령집회)과 같은 예배의 시리즈에만 넣습니다
 *   (시리즈 제목에 주일·금요가 둘 다 있거나 둘 다 없으면 어느 예배든 받음).
 * - 이미 들어 있는 영상은 건너뜁니다. 같은 예배를 다시 올려 예전 영상이 숨겨진 경우(hidden: true),
 *   시리즈에 있던 예전 영상 ID를 새 영상으로 바꿉니다.
 * - 숨긴 글은 넣지 않습니다.
 * - 새 시리즈 (--create 일 때만): 맞는 시리즈가 없고 그 영상이 최근(NEW_DAYS일 안) 것이면 시리즈를 새로 만듭니다.
 *   --create 없이 실행하면(월요일 자동 실행) 못 찾은 이름만 알립니다 (Actions 실행 요약에도 표시).
 *   설명란 이름에 오타가 있어도 잘못된 시리즈가 사이트에 올라가지 않도록, 이름을 확인한 뒤 따로 실행합니다.
 *   파일은 다음 번호(NN.md), 제목은 "주일예배 설교시리즈 [이름]" / "금요성령집회 설교시리즈 [이름]",
 *   썸네일은 첫 영상의 유튜브 썸네일을 public/images/series/ 에 받아서 씁니다 (관리 화면에서 언제든 바꿀 수 있음).
 * - 진행 중 표시: 예배(주일·금요)마다 가장 최근 영상이 들어간 시리즈를 "진행 중"으로, 같은 예배의 다른 시리즈는
 *   "종료"로 바꿉니다. 최근 영상이 없거나(NEW_DAYS일보다 오래됨) 주일·금요 공용 시리즈는 건드리지 않습니다.
 * - 시리즈 파일의 다른 내용은 건드리지 않습니다 (episodes, updated, ongoing 만).
 */
import { readFileSync, writeFileSync, appendFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

const SERMONS = 'src/content/posts/sermons';
const SERIES = 'src/content/series';
const dry = process.argv.includes('--dry');
const createFlag = process.argv.includes('--create');
const IMAGES = 'public/images/series';
const NEW_DAYS = 45;   // 이보다 오래된 영상으로는 새 시리즈를 만들거나 진행 중 표시를 바꾸지 않음
const LABEL = { sunday: '주일예배', friday: '금요성령집회' };

const unescape = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');
/** 비교용: 띄어쓰기·따옴표·괄호·문장부호를 빼고 소문자로 */
const norm = (s) => s.normalize('NFC').toLowerCase().replace(/[\s'"‘’“”`\[\]()<>{}「」『』【】|:：,.·•\-–—_!?~]/g, '');
const kindOf = (s) => (/주일/.test(s) ? 'sunday' : /금요/.test(s) ? 'friday' : '');

const split = (text) => {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  return m ? { fm: m[1], body: text.slice(m[0].length) } : null;
};

/** 영상 설명(글 본문 HTML)에서 "시리즈: 이름" 한 줄을 찾습니다 */
export function seriesLine(body) {
  const text = unescape(body.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''));
  for (const line of text.split('\n')) {
    const m = line.match(/시리즈\s*[:：]\s*(.+)$/);
    if (m) {
      const name = m[1].replace(/\s+/g, ' ').trim();
      if (name && !/^(없음|-)$/.test(name)) return name;
    }
  }
  return '';
}

/** 시리즈 이름에 맞는 시리즈 파일 하나 (없으면 null) */
export function pickSeries(all, name, kind) {
  const n = norm(name);
  if (!n) return null;
  // 주일·금요 시리즈는 따로라서, 영상과 다른 예배로만 표시된 시리즈에는 넣지 않습니다
  // (제목에 주일·금요가 둘 다 있거나 둘 다 없는 시리즈는 어느 예배든 받음)
  const fits = (t) => !kind || (/주일/.test(t) && /금요/.test(t)) || !kindOf(t) || kindOf(t) === kind;
  const found = all.filter((s) => norm(s.title).includes(n) && fits(s.title));
  // 진행 중인 것, 그다음 최근에 시작한 것
  found.sort((a, b) => (b.ongoing === true) - (a.ongoing === true) || String(b.date).localeCompare(String(a.date)));
  return found[0] || null;
}

/** 유튜브 썸네일을 받아 public/images/series/yt-<id>.jpg 로 저장하고 사이트 경로를 돌려줍니다 (실패하면 기본 이미지) */
async function fetchThumb(id, write) {
  const path = `/images/series/yt-${id}.jpg`;
  if (!write) return path;
  for (const size of ['maxresdefault', 'sddefault', 'hqdefault']) {
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${id}/${size}.jpg`);
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 2000) continue;   // 회색 "썸네일 없음" 그림
      mkdirSync(IMAGES, { recursive: true });
      writeFileSync(join('public', path), buf);
      return path;
    } catch { /* 다음 크기 */ }
  }
  return '/images/thumbnail-default.jpg';
}

export async function run({ write = !dry, create = createFlag, log = console.log, today = new Date() } = {}) {
  const recent = (d) => (today - new Date(String(d).slice(0, 10))) / 864e5 <= NEW_DAYS;
  // 영상 설교 글
  const sermons = [];
  for (const f of readdirSync(SERMONS)) {
    if (!f.endsWith('.md')) continue;
    const p = split(readFileSync(join(SERMONS, f), 'utf8'));
    if (!p) continue;
    const fm = parseDocument(p.fm).toJS() || {};
    if (!fm.youtube) continue;
    sermons.push({ file: f, title: String(fm.title ?? ''), date: String(fm.date ?? ''), youtube: String(fm.youtube), hidden: fm.hidden === true, series: seriesLine(p.body) });
  }
  sermons.sort((a, b) => a.date.localeCompare(b.date));
  const hiddenIds = new Set(sermons.filter((s) => s.hidden).map((s) => s.youtube));

  // 설교 시리즈
  const series = [];
  for (const f of readdirSync(SERIES)) {
    if (!f.endsWith('.md')) continue;
    const text = readFileSync(join(SERIES, f), 'utf8');
    const p = split(text);
    if (!p) continue;
    const doc = parseDocument(p.fm);
    const js = doc.toJS() || {};
    series.push({ file: f, text, body: p.body, doc, title: String(js.title ?? ''), ongoing: js.ongoing, date: js.date, changed: false });
  }

  const missing = new Map();
  const latest = {};   // 예배별 가장 최근 영상이 들어간 시리즈
  let added = 0;
  for (const s of sermons) {
    if (s.hidden || !s.series) continue;
    const kind = kindOf(s.title);
    let target = pickSeries(series, s.series, kind);
    if (!target && create && recent(s.date)) {
      // 사이트에 없는 새 시리즈 → 만들기
      const nums = series.map((t) => parseInt(t.file, 10)).filter((n) => !Number.isNaN(n));
      const file = `${Math.max(0, ...nums) + 1}.md`;
      const title = LABEL[kind] ? `${LABEL[kind]} 설교시리즈 [${s.series}]` : s.series;
      const day = s.date.slice(0, 10);
      const doc = parseDocument('x: 1');
      doc.delete('x');
      doc.set('title', title);
      doc.set('thumbnail', await fetchThumb(s.youtube, write));
      doc.set('ongoing', true);
      doc.set('date', day);
      doc.set('updated', day);
      doc.set('episodes', doc.createNode([]));
      target = { file, text: '', body: '', doc, title, ongoing: true, date: day, changed: true, created: true };
      series.push(target);
      log(`새 시리즈: ${file} ${title}`);
    }
    if (!target) { missing.set(s.series, (missing.get(s.series) || 0) + 1); continue; }
    if (kind && recent(s.date)) latest[kind] = target;   // 날짜순이라 마지막 것이 가장 최근
    let eps = target.doc.get('episodes');
    if (!eps) { target.doc.set('episodes', target.doc.createNode([])); eps = target.doc.get('episodes'); }
    eps.flow = false;   // "episodes: []" 로 시작한 새 시리즈도 한 줄에 하나씩 (제목의 쉼표가 깨지지 않게)
    const items = eps.items.map((it) => ({ node: it, title: String(it.get('title') ?? ''), youtube: String(it.get('youtube') ?? '') }));
    if (items.some((e) => e.youtube === s.youtube)) continue;
    // 다시 올린 영상: 같은 제목의 예전(숨긴) 영상이 시리즈에 있으면 ID만 바꿈
    const twin = items.find((e) => hiddenIds.has(e.youtube) && norm(e.title) === norm(s.title));
    if (twin) {
      twin.node.set('youtube', s.youtube);
      log(`바꿈: ${target.title} ← ${s.title} (${twin.youtube} → ${s.youtube})`);
    } else {
      const node = target.doc.createNode({ title: s.title, youtube: s.youtube });
      // 이 시리즈의 기존 에피소드와 같은 따옴표 모양으로 (51.md 는 "…", 61.md 는 따옴표 없음)
      const like = eps.items[eps.items.length - 1];
      for (const key of ['title', 'youtube']) {
        const type = like?.get(key, true)?.type;
        if (type) node.get(key, true).type = type;
      }
      eps.add(node);
      log(`추가: ${target.title} ← ${s.title}`);
    }
    const day = s.date.slice(0, 10);
    const upd = target.doc.get('updated');
    if (!upd || String(upd).slice(0, 10) < day) target.doc.set('updated', day);
    target.changed = true;
    added++;
  }

  // 진행 중 / 종료 표시
  for (const [kind, cur] of Object.entries(latest)) {
    for (const t of series) {
      const only = kindOf(t.title) === kind && !(/주일/.test(t.title) && /금요/.test(t.title));
      if (t !== cur && !only) continue;
      const want = t === cur;
      if ((t.doc.get('ongoing') === true) !== want) {
        t.doc.set('ongoing', want);
        t.changed = true;
        log(`${want ? '진행 중' : '종료'}: ${t.title}`);
      }
    }
  }

  for (const t of series.filter((t) => t.changed)) {
    const out = `---\n${t.doc.toString({ lineWidth: 0 }).replace(/\n$/, '')}\n---\n${t.body}`;
    if (write) writeFileSync(join(SERIES, t.file), out);
  }
  const hint = create
    ? `${NEW_DAYS}일보다 오래된 영상이라 새로 만들지 않았습니다. 관리 화면에서 이 이름이 들어간 시리즈를 만들면 다음 실행 때 들어갑니다`
    : '새 시리즈라면 이름이 맞는지 확인한 뒤 Actions 탭에서 create_series 를 켜고 실행하세요 (로컬: npm run sync:series -- --create)';
  for (const [name, n] of missing) log(`시리즈를 찾지 못함: "${name}" (영상 ${n}개) — ${hint}`);
  if (missing.size && process.env.GITHUB_STEP_SUMMARY) {
    const lines = [...missing].map(([name, n]) => `- "${name}" (영상 ${n}개)`).join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### 설교 시리즈를 찾지 못한 이름\n${lines}\n\n${hint}\n`);
  }
  log(added ? `${added}개 영상을 시리즈에 넣었습니다${write ? '' : ' (--dry: 저장 안 함)'}.` : '시리즈에 넣을 새 영상이 없습니다.');
  return { added, missing: [...missing.keys()], changed: series.filter((t) => t.changed).map((t) => t.file) };
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
