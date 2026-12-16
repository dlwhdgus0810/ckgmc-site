#!/usr/bin/env node
/**
 * 영상 설교 글을 설교 시리즈에 자동으로 넣습니다.
 *
 *   npm run sync:series              # 바꾼 시리즈 파일을 저장
 *   npm run sync:series -- --dry     # 무엇을 바꿀지만 출력 (파일은 그대로)
 *
 * 영상 설교 글(src/content/posts/sermons) 본문은 유튜브 영상 설명을 그대로 옮긴 것입니다.
 * 설명 안에 "📚 시리즈: 작은 순종의 무게" 같은 줄이 있으면, 이름이 맞는 설교 시리즈(src/content/series)의
 * 에피소드에 그 영상을 추가합니다. 줄이 없거나 맞는 시리즈가 없으면 아무것도 하지 않습니다.
 *
 * - 시리즈 찾기: 시리즈 제목에 그 이름이 들어 있으면 같은 시리즈로 봅니다 (띄어쓰기·따옴표·괄호 무시).
 *   주일·금요 시리즈는 따로라서, 영상 제목(주일예배/금요예배)과 같은 예배의 시리즈에만 넣습니다
 *   (시리즈 제목에 주일·금요가 둘 다 있거나 둘 다 없으면 어느 예배든 받음).
 * - 이미 들어 있는 영상은 건너뜁니다. 같은 예배를 다시 올려 예전 영상이 숨겨진 경우(hidden: true),
 *   시리즈에 있던 예전 영상 ID를 새 영상으로 바꿉니다.
 * - 숨긴 글은 넣지 않습니다. 사이트에 아직 없는 새 시리즈는 관리 화면에서 한 번 만들어 두면
 *   다음 실행 때 그동안의 영상이 모두 들어갑니다.
 * - 시리즈 파일의 다른 내용은 건드리지 않습니다 (episodes 와 updated 만).
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

const SERMONS = 'src/content/posts/sermons';
const SERIES = 'src/content/series';
const dry = process.argv.includes('--dry');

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

export function run({ write = !dry, log = console.log } = {}) {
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
  let added = 0;
  for (const s of sermons) {
    if (s.hidden || !s.series) continue;
    const target = pickSeries(series, s.series, kindOf(s.title));
    if (!target) { missing.set(s.series, (missing.get(s.series) || 0) + 1); continue; }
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

  for (const t of series.filter((t) => t.changed)) {
    const out = `---\n${t.doc.toString({ lineWidth: 0 }).replace(/\n$/, '')}\n---\n${t.body}`;
    if (write) writeFileSync(join(SERIES, t.file), out);
  }
  for (const [name, n] of missing) log(`시리즈를 찾지 못함: "${name}" (영상 ${n}개) — 관리 화면에서 이 이름이 들어간 시리즈를 만들면 다음 실행 때 들어갑니다`);
  log(added ? `${added}개 영상을 시리즈에 넣었습니다${write ? '' : ' (--dry: 저장 안 함)'}.` : '시리즈에 넣을 새 영상이 없습니다.');
  return { added, missing: [...missing.keys()], changed: series.filter((t) => t.changed).map((t) => t.file) };
}

if (import.meta.url === `file://${process.argv[1]}`) run();
