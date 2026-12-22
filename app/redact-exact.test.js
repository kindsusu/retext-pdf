// 자체 검사: node app/redact-exact.test.js
// 글자 고르기·가리기·상자 옮기기의 불변 규칙(2026-12-22 감사에서 나온 결함의 회귀 시험).
//   ① 가린 글자는 저장본에 없고 ② 안 가린 글자는 한 치도 움직이지 않으며 ③ 덮개는 옆 글자를 덮지 않는다
//   ④ 누른 자리의 글자가 골라진다 ⑤ 객체의 일부인 상자는 그 글자만 움직인다
const assert = require('assert');
const { open } = require('./pdf-engine');
const { groupLines } = require('./text-grouping');
const TS = require('./text-select');
const { maskParts, redactArea, editRuns } = require('./pdf-edit-service');
const { buildPdf } = require('./pdf-test-fixtures');

const mk = (content, page = {}) => buildPdf({ pages: [{ w: 400, h: 400, content, ...page }] });
const glyphsOf = (d) => d.objects(0).filter((o) => o.type === 'text' && o.glyphs).flatMap((o) => [...o.text].map((ch, k) => ({ ch, x: o.glyphs[k][0], y: o.glyphs[k][1], w: o.glyphs[k][2] }))).filter((g) => g.ch.trim());
const has = (list, g, tol) => list.some((q) => q.ch === g.ch && Math.hypot(q.x - g.x, q.y - g.y) <= tol);
const lines = (d) => groupLines(d.objects(0), { mergeStyledRuns: true });
function pick(d, word, nth = 0) {
  const L = lines(d), m = TS.build(L);
  let li = -1, at = -1, n = nth;
  L.forEach((l, k) => { for (let p = l.text.indexOf(word); p >= 0; p = l.text.indexOf(word, p + 1)) if (n-- === 0) { li = k; at = p; } });
  assert.ok(li >= 0, `시험 전제: "${word}"가 있다`);
  const a = m.lineStart[li] + at;
  return { m, a, b: a + word.length, parts: TS.partsOf(m, a, a + word.length) };
}

(async () => {
  // ── 가리기: 글자 배치 방식마다 옆 글자가 그대로인지 ──
  const T = 'BT /F1 12 Tf ', cases = {
    보통: `${T}50 300 Td (Name John tail) Tj ET`,
    자간: `${T}1.5 Tc 50 300 Td (Name John tail) Tj ET`,
    낱말간격: `${T}6 Tw 50 300 Td (Name John tail) Tj ET`,
    장평: `${T}80 Tz 1 Tc 50 300 Td (Name John tail) Tj ET`,
    커닝: `${T}50 300 Td [(Na) 90 (me ) -300 (Jo) 60 (hn ) -120 (ta) 40 (il)] TJ ET`,
    '90도': `${T}0 1 -1 0 100 100 Tm (Name John tail) Tj ET`,
    '30도': `${T}0.866 0.5 -0.5 0.866 80 80 Tm 1 Tc (Name John tail) Tj ET`,
    기울임: `${T}1 0 0.3 1 50 300 Tm (Name John tail) Tj ET`,
    뒤집힌좌표: `q 1 0 0 -1 0 400 cm ${T}1 0 0 -1 50 100 Tm (Name John tail) Tj ET Q`,
    그림자: `${T}50.6 299.4 Td (Name John tail) Tj ET ${T}50 300 Td (Name John tail) Tj ET`,
    두번그리기: `${T}50 300 Td (Name John tail) Tj ET ${T}50 300 Td (Name John tail) Tj ET`,
  };
  for (const [name, content] of Object.entries(cases)) {
    const d = await open(mk(content)), before = glyphsOf(d), { parts, m, a, b } = pick(d, 'John');
    const cut = m.chars.slice(a, b).map((c) => ({ ch: c.ch, x: c.p[0][0], y: c.p[0][1] }));
    const N = d.objects(0).length, r = maskParts(d, 0, parts, {});
    assert.ok(r.ok && !r.skipped.length, `${name}: ${JSON.stringify(r)}`);
    assert.strictEqual(d.objects(0).filter((o) => !o.mask && o.type === 'text').length, N, `${name}: 객체를 쪼개지 않는다`);
    const bytes = d.save(); d.close();
    const re = await open(bytes), after = glyphsOf(re);
    assert.ok(!/J\s*o\s*h\s*n/.test(re.pageText(0)), `${name}: 저장본에 가린 글자가 없다 — ${JSON.stringify(re.pageText(0))}`);
    const stay = before.filter((g) => 'Nametail'.includes(g.ch));
    assert.ok(stay.length >= 8 && cut.length === 4);
    for (const g of stay) assert.ok(has(after, g, 0.03), `${name}: "${g.ch}" (${g.x}, ${g.y}) 자리가 그대로다 — ${JSON.stringify(after.filter((q) => q.ch === g.ch))}`);
    re.close();
  }
  console.log('가리기: 옆 글자 제자리 OK', Object.keys(cases).join('·'));

  // 덮개는 고른 글자만: 회전한 줄에서도 옆 낱말을 덮지 않는다
  for (const name of ['보통', '90도', '30도', '기울임']) {
    const d = await open(mk(cases[name])), { parts, m, a, b } = pick(d, 'John'), n0 = d.objects(0).length;
    maskParts(d, 0, parts, { color: [255, 0, 0, 255] });
    assert.strictEqual(d.objects(0).length, n0 + 1, `${name}: 덮개 하나`);
    const raw = d._renderRaw(0, 2);
    const red = ([x, y]) => { const k = Math.round((400 - y) * 2) * raw.stride + Math.round(x * 2) * 4; return Math.abs(raw.data[k + 2] - raw.data[k]) > 140 && raw.data[k + 1] < 60; }; // RGB·BGR 어느 쪽이든
    m.chars.forEach((c, k) => {
      if (!c.ch.trim() || !c.b) return;
      const mid = [(c.p[0][0] + c.p[2][0]) / 2, (c.p[0][1] + c.p[2][1]) / 2];
      assert.strictEqual(red(mid), k >= a && k < b, `${name}: "${c.ch}"(${k}) 덮개 여부`);
    });
    d.close();
  }
  console.log('덮개: 고른 글자만 OK');

  // 한 객체의 두 구간을 한 번에 · 겹친 다른 글은 남는다
  {
    const d = await open(mk(`${T}1 Tc 50 300 Td (aa SEC1 bb SEC2 cc) Tj ET`));
    const before = glyphsOf(d), t = d.objects(0)[0].text;
    const r = maskParts(d, 0, ['SEC1', 'SEC2'].map((w) => ({ idx: 0, from: t.indexOf(w), to: t.indexOf(w) + 4 })), {});
    assert.ok(r.ok && !r.skipped.length);
    const after = glyphsOf(d);
    assert.strictEqual(after.map((g) => g.ch).join(''), 'aabbcc');
    for (const g of before.filter((q) => 'abc'.includes(q.ch))) assert.ok(has(after, g, 0.03), g.ch);
    d.close();
    const o = await open(mk(`${T}50 300 Td (guide text here) Tj ET BT /F1 10 Tf 52 301 Td (COMPANY) Tj ET`));
    const k = o.objects(0).findIndex((q) => q.text === 'COMPANY'), g0 = glyphsOf(o).filter((g) => /[a-z]/.test(g.ch));
    assert.ok(maskParts(o, 0, [{ idx: k, from: 0, to: 4 }], {}).ok);
    const g1 = glyphsOf(o);
    assert.ok(g0.every((g) => has(g1, g, 0.01)), '밑에 깔린 안내 글은 그대로');
    assert.deepStrictEqual(g1.filter((g) => /[A-Z]/.test(g.ch)).map((g) => g.ch).join(''), 'ANY');
    o.close();
  }
  // 숨은 대체 글(ActualText)도 지운다
  {
    const d = await open(mk(`/Span <</ActualText (John Smith)>> BDC ${T}50 150 Td (Jo) Tj ET ${T}70 150 Td (hn) Tj ET EMC ${T}50 100 Td (keep) Tj ET`));
    const o = d.objects(0).find((q) => /John/.test(q.text));
    assert.ok(o, '시험 전제: 대체 글이 읽힌다');
    maskParts(d, 0, [{ idx: o.idx, from: 0, to: o.text.length }], {});
    const re = await open(d.save()); d.close();
    assert.ok(!/John|Smith|hn/.test(re.pageText(0)) && /keep/.test(re.pageText(0)), JSON.stringify(re.pageText(0)));
    re.close();
  }
  // 영역 가리기: 덮개는 끈 네모뿐이고, 네모 밖 글자는 그대로 · 글자에 딱 맞춰 끌어도 '_'가 남지 않는다
  {
    const d = await open(mk(`${T}50 300 Td (aaa max_w bbb) Tj ET`)), { m, a, b } = pick(d, 'max_w'), cs = m.chars.slice(a, b);
    const rect = { x0: Math.min(...cs.map((c) => c.b.x0)), x1: Math.max(...cs.map((c) => c.b.x1)), y0: 299, y1: 310 };
    const r = redactArea(d, 0, rect, {});
    assert.deepStrictEqual(r.rects, [rect], '끈 네모만 덮는다');
    assert.strictEqual(glyphsOf(d).map((g) => g.ch).join(''), 'aaabbb');
    d.close();
  }
  console.log('두 구간·겹친 글·숨은 글·영역 OK');

  // 글자마다 객체인 큰 쪽도 몇 초 안에(객체 목록을 조각마다 다시 읽으면 1,500자에 29초 걸렸다)
  {
    let c = 'BT /F1 6 Tf ';
    for (let k = 0; k < 1000; k++) c += `1 0 0 1 ${20 + (k % 60) * 6} ${380 - Math.floor(k / 60) * 9} Tm (a) Tj `;
    const d = await open(mk(c + 'ET')), t = Date.now();
    redactArea(d, 0, { x0: 0, y0: 0, x1: 400, y1: 400 }, {});
    assert.strictEqual(glyphsOf(d).length, 0);
    assert.ok(Date.now() - t < 8000, `${Date.now() - t}ms`);
    d.close();
  }

  // ── 고르기: 글자 가운데를 누르면 그 글자, 겹친 글은 위에 보이는 것 ──
  for (const [name, content] of Object.entries(cases)) {
    if (name === '그림자') continue; // 두 겹이 모두 보인다 — 아래 겹침 시험이 다룬다
    const d = await open(mk(content)), m = TS.build(lines(d));
    m.chars.forEach((c, k) => {
      if (!c.b || !c.ch.trim()) return;
      const got = TS.charAt(m, (c.p[0][0] + c.p[2][0]) / 2, (c.p[0][1] + c.p[2][1]) / 2);
      assert.strictEqual(got, k, `${name}: "${c.ch}"(${k})를 누르면 ${got}`);
    });
    d.close();
  }
  {
    const d = await open(mk(`${T}50 300 Td (guide text here) Tj ET BT /F1 10 Tf 52 301 Td (COMPANY) Tj ET`)), m = TS.build(lines(d));
    const top = m.chars.findIndex((c) => c.ch === 'P'), c = m.chars[top];
    assert.strictEqual(TS.charAt(m, (c.b.x0 + c.b.x1) / 2, (c.b.y0 + c.b.y1) / 2), top, '겹친 자리는 나중에 그린 글자');
    d.close();
  }
  console.log('고르기: 누른 글자 OK');

  // ── 상자: 객체 하나로 그린 표 한 행에서 한 칸만 옮긴다 ──
  {
    const d = await open(mk(`${T}50 300 Td [(Name) -6000 (John) -6000 (Seoul)] TJ ET`)), L = lines(d);
    assert.deepStrictEqual(L.map((l) => l.text.trim()), ['Name', 'John', 'Seoul'], '시험 전제: 칸마다 상자');
    const before = glyphsOf(d), john = L[1].objs[0];
    const c = d.detachParts(0, [{ idx: john.idx, from: john.partFrom, to: john.partFrom + john.text.length }]);
    assert.ok(c.ok && c.idxs.length === 1 && c.idxs[0] !== john.idx, JSON.stringify(c));
    const mid = glyphsOf(d);
    for (const g of before) assert.ok(has(mid, g, 0.03), `떼기만 해서는 "${g.ch}"가 안 움직인다`);
    d.move(0, c.idxs, 0, -50);
    const re = await open(d.save()), after = glyphsOf(re); d.close();
    before.forEach((g) => {
      const inJohn = g.x > john.bounds.x0 - 1 && g.x < john.bounds.x1;
      assert.ok(has(after, { ...g, y: g.y - (inJohn ? 50 : 0) }, 0.05), `"${g.ch}" ${inJohn ? '만 내려간다' : '는 그대로다'}`);
    });
    // 객체 전부를 담은 상자는 나누지 않는다
    assert.deepStrictEqual(re.detachParts(0, [{ idx: 0 }]).idxs, [0]);
    re.close();
  }
  console.log('상자: 한 칸만 옮기기 OK');

  // ── 가린 줄을 다시 고치기: 자간·커닝이 있는 줄도 거절하지 않고, 안 고친 글자는 제자리 ──
  // (고친 낱말은 통째로 다시 쓴다 — 그 낱말 안의 자간은 기본값이 된다)
  const kept = { 보통: '(Name John kept word tail) Tj', 자간: '1.5 Tc (Name John kept word tail) Tj', 커닝: '[(Name Jo) 60 (hn ke) 80 (pt wo) -70 (rd tail)] TJ' };
  for (const [name, op] of Object.entries(kept)) {
    const d = await open(mk(`${T}50 300 Td ${op} ET`)), { parts } = pick(d, 'John');
    maskParts(d, 0, parts, {});
    const before = glyphsOf(d), line = lines(d)[0];
    assert.match(line.text, /^Name ?■+ ?kept word tail$/, `${name}: 가린 자리는 ■로 이어진 한 줄 — ${line.text}`);
    const objs = line.objs.map((o) => ({ idx: o.idx, text: o.text, ...(o.partFrom != null ? { from: o.partFrom, to: o.partFrom + o.text.length } : {}) }));
    const r = editRuns(d, 0, { lines: [{ objs, seps: line.seps }], oldText: line.text, newText: line.text + 'XY' });
    assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
    const re = await open(d.save()), after = glyphsOf(re); d.close();
    for (const g of before.slice(0, -4)) assert.ok(has(after, g, 0.05), `${name}: 고친 뒤 "${g.ch}" (${g.x}) 제자리 — ${JSON.stringify(after.filter((q) => q.ch === g.ch))}`);
    assert.strictEqual(after.length, before.length + 2);
    re.close();
  }
  console.log('가린 줄 다시 고치기 OK');
  console.log('redact-exact 모두 통과');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
