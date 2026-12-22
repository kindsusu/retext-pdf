// 자체 검사: node app/pdf-engine.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const jpeg = require('jpeg-js');
const { open, merge } = require('./pdf-engine');

const WS = path.join(__dirname, '..', 'workspace');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 시험용 픽셀 만들기 (P4 이미지 검사)
const solidRGBA = (w, h, [r, g, b]) => {
  const d = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 255; }
  return d;
};
// 압축이 잘 안 되는 노이즈 이미지 — 실제로 용량이 큰 사진 역할 (다운샘플링 검사용)
const noiseRGBA = (w, h) => {
  const d = Buffer.alloc(w * h * 4);
  let s = 7; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    d[p] = x * 255 / w; d[p + 1] = y * 255 / h; d[p + 2] = rnd() * 255; d[p + 3] = 255;
  }
  return d;
};

// 손으로 만든 한 쪽짜리 PDF (xref 오프셋까지 정확히). 폰트 F1 = Helvetica. pageExtra는 페이지 사전에 더할 항목(/CropBox, /Rotate)
const mkPdf = ({ content, w = 400, h = 400, pageExtra = '' }) => {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ${pageExtra} /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.7\n'; const offs = [];
  objs.forEach((o, k) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${k + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')
    + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
};

(async () => {
  // --- sample.pdf (Helvetica, 한글 글리프 없음) ---
  const src = fs.readFileSync(path.join(WS, 'sample.pdf'));
  let doc = await open(src);

  assert.strictEqual(doc.pageCount, 1);
  const size = doc.pageSize(0);
  console.log('pageSize', size);
  assert.ok(size.w > 0 && size.h > 0);

  const objs = doc.objects(0);
  const texts = objs.filter((o) => o.type === 'text');
  assert.strictEqual(texts.length, 8, '텍스트 객체 8개');
  assert.strictEqual(texts[0].text, 'Retext PDF engine test - sample file.');
  assert.strictEqual(texts[0].font, 'Helvetica');
  assert.strictEqual(texts[0].size, 12);
  assert.ok(texts[0].bounds.x1 > texts[0].bounds.x0);
  console.log('objects[0]', JSON.stringify(texts[0]));

  const png = await doc.render(0, 1);
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'PNG 시그니처');
  console.log('render bytes', png.length);

  // 한글 → Helvetica에 글리프 없음 → 폴백 기대
  const r1 = doc.setText(0, 0, 'EDITED 에디터 한글');
  console.log('setText(한글)', r1);
  assert.strictEqual(r1.ok, true);
  if (process.platform === 'win32') assert.strictEqual(r1.fallbackFont, true, '한글은 폴백 폰트여야 함');

  const saved = doc.save();
  assert.ok(saved.length > 0);
  fs.writeFileSync(path.join(WS, 'sample-edited.pdf'), saved);
  console.log('saved bytes', saved.length);
  doc.close();

  // 저장본 재열기 → 텍스트 확인
  const doc2 = await open(saved);
  const reText = doc2.objects(0).filter((o) => o.type === 'text').map((o) => o.text).join('\n');
  assert.ok(reText.includes('EDITED'), '저장본에 EDITED 있음');
  console.log('reloaded first text', JSON.stringify(doc2.objects(0)[0].text));
  doc2.close();

  // 라틴 전용 → 원본 폰트 유지
  doc = await open(src);
  const r2 = doc.setText(0, 0, 'EDITED');
  console.log('setText(라틴)', r2);
  assert.deepStrictEqual(r2, { ok: true, fallbackFont: false });
  assert.strictEqual(doc.objects(0)[0].font, 'Helvetica');
  doc.close();

  // --- 한글 PDF(있을 때만): 서브셋 폰트에서 원본 유지 여부 확인 ---
  const ko = path.join(WS, '회의록_초안.pdf');
  if (fs.existsSync(ko)) {
    const koBuf = fs.readFileSync(ko);
    let d = await open(koBuf);
    const t = d.objects(0).filter((o) => o.type === 'text' && /[가-힣]/.test(o.text || ''));
    if (t.length) {
      // (a) 문서에 없던 한글 → 서브셋에 글리프가 없으므로 폴백 기대
      const r = d.setText(0, t[0].idx, '쀍뷁쭶 에디터 엔진 검사');
      console.log(`[회의록_초안.pdf] font=${t[0].font} "${t[0].text}" → ${JSON.stringify(r)} (${r.fallbackFont ? '폴백 폰트' : '원본 폰트 유지'})`);
      assert.strictEqual(r.ok, true);
      const p = await d.render(0, 1);
      assert.ok(p.subarray(0, 8).equals(PNG_SIG));
      assert.ok(d.save().length > 0);
      d.close();

      // (b) 그 객체에 원래 있던 글자만 다시 넣으면 원본 폰트가 유지돼야 한다
      d = await open(koBuf);
      const same = d.setText(0, t[0].idx, (t[0].text || '').trim());
      console.log(`[회의록_초안.pdf] 원본 글자 재입력 → ${JSON.stringify(same)}`);
      assert.deepStrictEqual(same, { ok: true, fallbackFont: false }, '원래 있던 글자는 원본 폰트 유지');
      d.close();
    } else { console.log('[회의록_초안.pdf] 한글 텍스트 객체 없음'); d.close(); }
  } else console.log('[회의록_초안.pdf] 없음 — 건너뜀');

  // --- D: 폴백 폰트 서브셋 — 폴백 편집이 파일을 MB 단위로 불리지 않아야 한다 ---
  // (원본 회의록_초안.pdf는 건드리지 않는다. 저장본은 메모리에서만 검사)
  if (fs.existsSync(ko)) {
    const koBuf = fs.readFileSync(ko);
    const d = await open(koBuf);
    const ts = d.objects(0).filter((o) => o.type === 'text' && (o.text || '').trim());
    assert.ok(ts.length >= 2, '텍스트 객체 2개 이상');

    const NEW1 = '에디터 검수 테스트';
    const e1 = d.setText(0, ts[0].idx, NEW1);
    assert.deepStrictEqual({ ok: e1.ok, fallbackFont: e1.fallbackFont }, { ok: true, fallbackFont: true }, '서브셋에 없는 한글 → 폴백');
    assert.ok(e1.substitute && e1.substitute.used, `v6 Wave B: 쓴 대체 글꼴을 알린다 ${JSON.stringify(e1.substitute)}`);
    const s1 = d.save();
    const g1 = s1.length - koBuf.length;
    console.log(`[서브셋] 원본 ${koBuf.length} → 폴백 1회 ${s1.length} (+${g1})`);
    assert.ok(g1 < 150000, `폴백 1회 증가가 150KB 미만이어야 함 (실제 +${g1})`);

    // 두 번째 폴백 편집(다른 객체·다른 글자) — 합집합 서브셋이라 증가가 계속 작아야 한다
    const e2 = d.setText(0, ts[1].idx, '쀍뷁쭶 두 번째 폴백');
    assert.strictEqual(e2.ok, true);
    const s2 = d.save();
    const g2 = s2.length - koBuf.length;
    console.log(`[서브셋] 폴백 2회 ${s2.length} (+${g2}) fallbackFont=${e2.fallbackFont}`);
    assert.ok(g2 < 150000, `폴백 2회 증가가 150KB 미만이어야 함 (실제 +${g2})`);
    d.close();

    // 저장본 재열기 → 텍스트 + 실제로 그려졌는지(픽셀) 확인
    const d2 = await open(s2);
    const edited = d2.objects(0).find((o) => (o.text || '').includes(NEW1));
    assert.ok(edited, '저장본에서 편집한 텍스트를 다시 읽을 수 있어야 함');
    const { h } = d2.pageSize(0);
    const raw = d2._renderRaw(0, 1);
    const x0 = Math.max(0, Math.floor(edited.bounds.x0)), x1 = Math.min(raw.w, Math.ceil(edited.bounds.x1));
    const y0 = Math.max(0, Math.floor(h - edited.bounds.y1)), y1 = Math.min(raw.h, Math.ceil(h - edited.bounds.y0));
    let dark = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (raw.data[y * raw.stride + x * 4] < 200) dark++;
    console.log(`[서브셋] 편집 영역 ${x1 - x0}x${y1 - y0}px, 진한 픽셀 ${dark}`);
    assert.ok(dark > 20, '편집한 글자가 실제로 렌더돼야 함(빈 칸/투명 아님)');
    d2.close();
  }

  // --- H: charBoxes / move / addRect / redact / pageText ---
  {
    const d = await open(src);
    const o0 = d.objects(0)[0];

    // charBoxes: 글자 수가 문자열 길이와 같고, x0가 오름차순, 객체 bounds 안
    // (공백도 상자를 받는다 — 높이 0의 얇은 상자. 인덱스를 문자열과 맞추려면 그대로 두는 게 맞다)
    const cb = d.charBoxes(0, 0);
    assert.strictEqual(cb.length, o0.text.length, 'charBoxes 개수 = 글자 수');
    assert.strictEqual(cb.length, 37);
    assert.strictEqual(cb.map((c) => c.ch).join(''), o0.text, 'charBoxes 순서 = 문자열 순서');
    for (let k = 1; k < cb.length; k++) assert.ok(cb[k].x0 > cb[k - 1].x0, `x0 오름차순 (${k})`);
    for (const c of cb) {
      assert.ok(c.x0 >= o0.bounds.x0 - 1 && c.x1 <= o0.bounds.x1 + 1, 'x가 bounds 안');
      assert.ok(c.y0 >= o0.bounds.y0 - 1 && c.y1 <= o0.bounds.y1 + 1, 'y가 bounds 안');
    }
    console.log('charBoxes', cb.length, JSON.stringify(cb[0]));

    // move
    const b0 = d.objects(0)[1].bounds;
    assert.deepStrictEqual(d.move(0, [1], 20, -10), { ok: true, moved: 1 });
    const b1 = d.objects(0)[1].bounds;
    for (const [k, dv] of [['x0', 20], ['x1', 20], ['y0', -10], ['y1', -10]]) {
      assert.ok(Math.abs(b1[k] - (b0[k] + dv)) < 0.01, `move ${k}: ${b0[k]} → ${b1[k]}`);
    }
    assert.deepStrictEqual(d.move(0, [999], 1, 1), { ok: false, moved: 0 }, '범위 밖 idx는 무시');
    console.log('move', b0.x0.toFixed(2), '→', b1.x0.toFixed(2));

    // addRect
    const nBefore = d.objects(0).length;
    const rect = { x0: 100, y0: 100, x1: 200, y1: 130 };
    const { idx: rIdx } = d.addRect(0, rect, [0, 0, 0, 255]);
    const ro = d.objects(0);
    assert.strictEqual(ro.length, nBefore + 1, '객체 1개 늘어남');
    assert.strictEqual(ro[rIdx].type, 'path');
    for (const k of ['x0', 'y0', 'x1', 'y1']) assert.ok(Math.abs(ro[rIdx].bounds[k] - rect[k]) < 0.01, `rect ${k}`);
    console.log('addRect idx', rIdx, JSON.stringify(ro[rIdx].bounds));

    // K: 마크 — addRect가 만든 객체만 mask:true, 나머지는 전부 false
    assert.strictEqual(ro[rIdx].mask, true, '사각형은 mask:true');
    for (let k = 0; k < ro.length; k++) if (k !== rIdx) assert.strictEqual(ro[k].mask, false, `idx ${k}는 mask:false`);

    // K: 저장 → 재열기해도 마크가 살아남는다
    const savedRect = d.save();
    const dr = await open(savedRect);
    const rro = dr.objects(0);
    assert.strictEqual(rro.length, ro.length, '재열기 후 객체 수 동일');
    assert.strictEqual(rro[rIdx].mask, true, '저장·재열기 후에도 mask:true 유지');
    dr.close();

    // K: removeObject — 삭제하면 객체 수가 다시 줄어든다
    assert.deepStrictEqual(d.removeObject(0, rIdx), { ok: true });
    assert.strictEqual(d.objects(0).length, nBefore, 'removeObject 후 원래 개수로 복귀');
    assert.deepStrictEqual(d.removeObject(0, 999), { ok: false }, '범위 밖 idx는 실패');
    d.close();
  }

  // redact — 글자가 실제로 사라지고, 앞뒤는 제자리, 검은 사각형이 덮는다
  {
    const d = await open(src);
    const line = d.objects(0)[5].text;
    assert.strictEqual(line, '1. Editing is local; nothing at all leaves your computer.');
    const from = line.indexOf('local');
    const boxesBefore = d.charBoxes(0, 5);
    const r = d.redact(0, 5, from, from + 5);
    console.log('redact', JSON.stringify(r));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.inserted, -1, '객체를 쪼개지 않고 글자만 뺀다');
    assert.strictEqual(r.rects.length, 1);

    // K: redact가 얹은 사각형(마지막 객체)도 addRect를 거치므로 mask:true여야 함
    const objsAfterRedact = d.objects(0);
    assert.strictEqual(objsAfterRedact[objsAfterRedact.length - 1].mask, true, 'redact의 가림 사각형은 mask:true');

    const pt = d.pageText(0);
    assert.ok(!pt.includes('local'), '"local"이 페이지 텍스트에 남으면 안 됨');
    assert.ok(pt.includes('1. Editing is '), '앞부분 유지');
    assert.ok(pt.includes('; nothing at all'), '뒷부분 유지');

    const objs = d.objects(0);
    assert.match(objs[5].text, /^1\. Editing is ; nothing at all leaves your computer\.$/);
    assert.strictEqual(objs.length, objsAfterRedact.length);

    // 뒷부분이 원래 자리에 남았는지 (자간·커닝까지 그대로)
    const suffixBoxes = d.charBoxes(0, 5).slice(objs[5].text.indexOf(';'));
    const err = suffixBoxes[0].x0 - boxesBefore[from + 5].x0;
    console.log('suffix 위치 오차', err.toFixed(3), 'pt');
    assert.ok(Math.abs(err) < 0.02, `뒷부분이 0.02pt 안에서 제자리 (실제 ${err})`);
    assert.ok(Math.abs(suffixBoxes[0].y0 - boxesBefore[from + 5].y0) < 0.01, '세로 위치 유지');

    // 픽셀: 사각형 영역은 거의 전부 검고, 뒷부분 영역에는 글자 픽셀이 남아 있다
    const { h } = d.pageSize(0);
    const raw = d._renderRaw(0, 1);
    const darkFrac = (b, lim = 60) => {
      const x0 = Math.max(0, Math.ceil(b.x0 + 1)), x1 = Math.min(raw.w, Math.floor(b.x1 - 1));
      const y0 = Math.max(0, Math.ceil(h - b.y1 + 1)), y1 = Math.min(raw.h, Math.floor(h - b.y0 - 1));
      let dark = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, n++) if (raw.data[y * raw.stride + x * 4] < lim) dark++;
      return { dark, n, frac: n ? dark / n : 0 };
    };
    const inRect = darkFrac(r.rects[0]);
    console.log('사각형 영역', JSON.stringify(inRect));
    assert.ok(inRect.n > 50 && inRect.frac > 0.95, `가린 자리는 거의 전부 검어야 함 (${inRect.frac})`);
    const sufBox = { x0: suffixBoxes[0].x0, y0: objs[6].bounds.y0, x1: suffixBoxes[8].x1, y1: objs[6].bounds.y1 };
    const inSuf = darkFrac(sufBox, 200);
    console.log('뒷부분 영역', JSON.stringify(inSuf));
    assert.ok(inSuf.dark > 20 && inSuf.frac < 0.6, '뒷부분은 글자로 남아 있어야 함(검은 칠 아님)');

    // 저장 → 재열기: 마스킹이 살아남는다
    const s = d.save();
    d.close();
    const d2 = await open(s);
    const pt2 = d2.pageText(0);
    assert.ok(!pt2.includes('local'), '저장본에도 "local"이 없어야 함');
    assert.ok(pt2.includes('; nothing at all'), '저장본에 뒷부분 유지');
    console.log('저장 후 재열기 OK', s.length, 'bytes');
    d2.close();
  }

  // 줄바꿈 편집: '\n'이 □가 되지 않고 줄마다 객체가 생겨 아래로 배치돼야 한다
  {
    const d = await open(src);
    const before = d.objects(0), t2 = before[2];
    const r = d.setText(0, 2, 'first line\nsecond line\nthird');
    assert.deepStrictEqual({ ok: r.ok, inserted: r.inserted, fb: r.fallbackFont }, { ok: true, inserted: 2, fb: false });
    const after = d.objects(0), L = r.lineIdxs.map((k) => after[k]);
    assert.strictEqual(after.length, before.length + 2, '줄 수만큼 객체 추가');
    assert.deepStrictEqual(r.lineIdxs, [2, before.length, before.length + 1], '추가 줄은 맨 뒤(가장 위 z-순서)에');
    assert.deepStrictEqual(L.map((o) => o.text), ['first line', 'second line', 'third']);
    assert.ok(L[1].bounds.y1 < t2.bounds.y0 + 1 && L[2].bounds.y1 < L[1].bounds.y0 + 1, '각 줄이 앞 줄 아래에');
    assert.ok(Math.abs(L[1].bounds.x0 - L[0].bounds.x0) < 1, '왼쪽 정렬 유지');
    assert.ok(!d.pageText(0).includes('�'), '□ 없음');
    assert.ok(r.group && L.every((o) => o.group === r.group), '줄바꿈 줄들은 같은 그룹 마크');
    assert.ok(after.filter((o) => o.group === r.group).length === 3, '그룹은 정확히 3개 객체');
    // 그룹 마크 저장·재열기 유지, 사용자 그룹 설정/해제
    const d2 = await open(d.save());
    assert.strictEqual(d2.objects(0).filter((o) => o.group === r.group).length, 3, '저장 후에도 그룹 유지');
    const g = d2.setGroup(0, [0, 1]); assert.ok(g.ok && g.id && g.count === 2);
    assert.deepStrictEqual(d2.objects(0).slice(0, 2).map((o) => o.group), [g.id, g.id], '사용자 그룹 설정');
    d2.setGroup(0, [0, 1], null);
    assert.deepStrictEqual(d2.objects(0).slice(0, 2).map((o) => o.group), [null, null], '그룹 해제');
    const s1 = d2.setText(0, 2, 'single'); assert.strictEqual(d2.objects(0)[2].group, null, '한 줄로 되돌리면 줄바꿈 그룹 표시 제거');
    d2.close();
    console.log('줄바꿈 편집 OK', L.map((o) => `${o.text}@y${o.bounds.y0.toFixed(1)}`).join(' | '), '| 그룹', r.group);
    d.close();
  }

  // 배경색 추출: 흰 페이지의 글자 영역은 흰색, 검은 사각형 위는 검정, 'auto' 마스킹은 그 색으로 덮는다
  {
    const d = await open(src);
    const t = d.objects(0)[5];
    const white = d.sampleColor(0, t.bounds);
    assert.ok(white.slice(0, 3).every((v) => v >= 250), `흰 배경 추출: ${white}`);
    d.addRect(0, { x0: 300, y0: 300, x1: 400, y1: 340 }, [0, 0, 0, 255]);
    const black = d.sampleColor(0, { x0: 310, y0: 305, x1: 390, y1: 335 });
    assert.ok(black.slice(0, 3).every((v) => v <= 5), `검정 추출: ${black}`);
    const rr = d.redact(0, 5, 3, 10, 'auto');
    assert.ok(rr.ok, 'auto 색 마스킹');
    const objs = d.objects(0), last = objs[objs.length - 1];
    assert.ok(last.mask && last.color.slice(0, 3).every((v) => v >= 250), `auto 마스킹 사각형은 배경색(흰색): ${last.color}`);
    console.log('배경색 추출 OK 흰', white.slice(0, 3), '검', black.slice(0, 3));
    d.close();
  }

  // 투명 글자 편집 실패: 덮개만 남아서 그림 속 원문을 지우면 안 된다.
  {
    const d = await open(src);
    const b = d.objects(0)[1].bounds;
    assert.ok(d._setFillColor(0, 1, [0, 0, 0, 0]));
    d.addRect(0, b, [20, 60, 180, 255]); // 보이는 그림을 흉내 낸다.
    const before = d.objects(0), pixels = d._renderRaw(0, 1).data;
    const r = d.setText(0, 1, '\u{10ffff}'); // 원본·폴백 폰트 모두 지원하지 않는 문자
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(d.objects(0), before, '실패하면 덮개 추가 없이 원본 객체 보존');
    assert.ok(d._renderRaw(0, 1).data.equals(pixels), '실패하면 원본 픽셀 보존');
    const reopened = await open(d.save());
    assert.strictEqual(reopened.objects(0).length, before.length, '저장 후에도 불필요한 덮개 없음');
    assert.ok(reopened._renderRaw(0, 1).data.equals(pixels), '저장·재열기 후에도 원본 화면 보존');
    reopened.close();
    const { idx } = d.addRect(0, b, [0, 0, 0, 0]);
    const shapes = d.objects(0);
    assert.strictEqual(d.setText(0, idx, 'invalid').ok, false, '투명 도형은 텍스트 편집 대상 아님');
    assert.deepStrictEqual(d.objects(0), shapes, '투명 도형 편집 실패 시에도 객체 보존');
    d.close();
    console.log('투명 글자 편집 실패 시 원본 보존 OK');
  }

  // 투명 글자(알파 0, PowerPoint 그림 위 검색용) 편집: 배경 사각형으로 덮고 글자를 보이게 맨 위에 다시 그린다
  {
    const d = await open(src);
    const before = d.objects(0), b = before[1].bounds;
    d.addRect(0, b, [255, 255, 255, 255]); // 원래 글자를 흰 사각형으로 가려 "글자 없는" 그림 상태를 흉내
    assert.ok(d._setFillColor(0, 1, [0, 0, 0, 0]), '알파 0');
    const hiddenObj = d.objects(0)[1];
    assert.strictEqual(hiddenObj.hidden, true, '알파 0 텍스트는 hidden으로 표시');
    const dark = (bb) => { const r = d._renderRaw(0, 1); let n = 0; for (let y = Math.floor(842 - bb.y1); y < Math.ceil(842 - bb.y0); y++) for (let x = Math.floor(bb.x0); x < Math.ceil(bb.x1); x++) { const p = y * r.stride + x * 4; if (r.data[p] < 100) n++; } return n; };
    assert.strictEqual(dark(b), 0, '편집 전: 글자가 보이지 않음');
    const r = d.setText(0, 1, 'REVEALED');
    assert.ok(r.ok && r.idx != null, `투명 글자 편집: ${JSON.stringify(r)}`);
    const after = d.objects(0), last = after[after.length - 1];
    assert.strictEqual(last.text, 'REVEALED', '편집된 글자가 맨 위 객체');
    assert.ok(last.color[3] >= 250, `보이는 알파(254: PDFium이 1.0은 기록하지 않아 254로 둔다): ${last.color[3]}`);
    assert.ok(dark(last.bounds) > 20, '편집 후: 글자가 실제로 그려짐');
    // 저장·재열기(=실행 취소 경로) 후에도 보여야 한다 — PDFium이 알파 1.0을 기록하지 않아 투명으로 되돌아가던 버그
    const d2 = await open(d.save());
    const again = d2.objects(0).find((o) => o.text === 'REVEALED');
    assert.ok(again && !again.hidden && again.color[3] >= 250, `재열기 후 여전히 보임: ${JSON.stringify(again && again.color)}`);
    // 재열기 뒤 그 객체를 다시 고치면(대체 폰트 "Untitled") 제자리 SetText가 아니라 새 서브셋 객체로 다시 만들어야 글자가 안 깨진다
    const re = d2.setText(0, again.idx, 'REVEALED 다시');
    assert.ok(re.ok && re.fallbackFont, `재열기 후 재편집은 대체 경로: ${JSON.stringify(re)}`);
    const reObj = d2.objects(0).find((o) => o.text === 'REVEALED 다시');
    const fresh = await open(src); const fr = fresh.setText(0, 1, 'REVEALED 다시'); const frObj = fresh.objects(0)[fr.idx != null ? fr.idx : 1];
    const w1 = reObj.bounds.x1 - reObj.bounds.x0, w2 = frObj.bounds.x1 - frObj.bounds.x0;
    assert.ok(Math.abs(w1 - w2) < 1, `재편집 글자 폭이 새 문서 편집과 같아야 함(대체 폰트 유지): ${w1.toFixed(1)} vs ${w2.toFixed(1)}`);
    fresh.close();
    d2.close();
    console.log('투명 글자 드러내기 OK, 진한 픽셀', dark(last.bounds), '· 재열기 후 알파', again.color[3]);
    d.close();
  }

  // 파일에 이미 ca=0 리소스가 있는 경우: 메모리에서 투명도를 바꾸는 검사만으로는
  // 중간 GenerateContent가 잘못된 ExtGState를 재사용하는 저장 회귀를 잡지 못한다.
  for (const replacement of ['RELOADED', '저장 후에도 보이는 글자']) {
    const seed = await open(src);
    const bounds = seed.objects(0)[1].bounds;
    seed.addRect(0, bounds, [255, 255, 255, 255]);
    seed._setFillColor(0, 1, [0, 0, 0, 0]);
    const input = seed.save();
    seed.close();
    const d = await open(input);
    assert.strictEqual(d.objects(0)[1].hidden, true, '파일에서 읽은 투명 글자');
    const r = d.setText(0, 1, replacement);
    assert.ok(r.ok && r.revealed, '불러온 투명 글자 편집 성공');
    assert.strictEqual(r.fallbackFont, replacement !== 'RELOADED', '원본·폴백 폰트 각각 검사');
    const reopened = await open(d.save());
    const edited = reopened.objects(0).find((o) => o.text === replacement);
    assert.ok(edited && !edited.hidden && edited.color[3] >= 250, '편집·저장·재열기 뒤에도 표시 텍스트');
    const raw = reopened._renderRaw(0, 1), height = reopened.pageSize(0).h;
    let dark = 0;
    for (let y = Math.max(0, Math.floor(height - edited.bounds.y1)); y < Math.min(raw.h, Math.ceil(height - edited.bounds.y0)); y++) {
      for (let x = Math.max(0, Math.floor(edited.bounds.x0)); x < Math.min(raw.w, Math.ceil(edited.bounds.x1)); x++) {
        if (raw.data[y * raw.stride + x * 4] < 100) dark++;
      }
    }
    assert.ok(dark > 20, '재열기한 편집 영역에 실제 글자 픽셀 존재');
    reopened.close();
    d.close();
  }
  console.log('파일에서 읽은 투명 글자: 원본·폴백 폰트 저장 회귀 OK');

  // 폭 맞춤: 긴 글이 maxWidth 안에서 줄바꿈되거나(wrap) 축소돼야(shrink) 한다
  {
    const long = 'This sentence is deliberately much longer than the original line so that it must wrap into several lines.';
    const d = await open(src);
    const r = d.fitText(0, 5, long, 200, 'wrap');
    assert.ok(r.ok && r.wrapped >= 2, 'wrap: 2줄 이상');
    const objs = d.objects(0);
    for (const k of r.lineIdxs) assert.ok(objs[k].bounds.x1 - objs[k].bounds.x0 <= 201, `wrap: 객체 ${k} 폭 ≤ 200`);
    assert.strictEqual(r.lineIdxs.map((k) => objs[k].text).join(' '), long, 'wrap: 글자 손실 없음');
    console.log('폭 맞춤 wrap OK', r.wrapped, '줄');
    d.close();
    const d2 = await open(src);
    const r2 = d2.fitText(0, 5, long, 200, 'shrink');
    const b = d2.objects(0)[5].bounds;
    assert.ok(r2.ok && r2.scaled < 1 && b.x1 - b.x0 <= 201, `shrink: 폭 ${(b.x1 - b.x0).toFixed(1)} ≤ 200, scale ${r2.scaled}`);
    console.log('폭 맞춤 shrink OK', r2.scaled.toFixed(3));
    d2.close();
  }

  // redact — 한글(서브셋 폰트, Chromium이 조각낸 텍스트 객체)
  if (fs.existsSync(ko)) {
    const koBuf = fs.readFileSync(ko);
    const d = await open(koBuf);
    // 회귀: 객체 텍스트 끝의 공백(Word/Excel/Chromium 출력)은 텍스트 페이지에 없다 → charBoxes가 합성 상자로 길이를 맞춰야 한다.
    //       안 맞으면 redact가 charmap으로 실패하고 서버가 객체 전체를 가려 버린다(사용자 보고: "선택 가리기가 전체 가리기가 됨").
    const texts = d.objects(0).filter((o) => o.type === 'text');
    const trailing = texts.filter((o) => /\s$/.test(o.text));
    assert.ok(trailing.length > 0, '뒤 공백 조각이 시험지에 있어야 함');
    assert.ok(trailing.every((o) => d.charBoxes(0, o.idx).length === o.text.length), '뒤 공백 조각도 charBoxes 길이 = 텍스트 길이');
    assert.strictEqual(texts.filter((o) => d.charBoxes(0, o.idx).length !== o.text.length).length, 0, '페이지 0 전 객체 대응');
    console.log(`[회의록] 뒤 공백 조각 ${trailing.length}개 charBoxes 대응 OK`);
    // 조각 중 3글자 이상인 것 하나 (charBoxes와 글자 수가 맞는 것)
    const frag = d.objects(0).find((o) => o.type === 'text' && (o.text || '').trim().length >= 3
      && d.charBoxes(0, o.idx).length === o.text.length);
    assert.ok(frag, '3글자 이상 텍스트 조각이 있어야 함');
    assert.ok(d.pageText(0).includes(frag.text), '원래 페이지 텍스트에 조각이 있음');
    const mid = Math.floor(frag.text.length / 2);
    const r = d.redact(0, frag.idx, mid, mid + 1);
    console.log(`[회의록] ${JSON.stringify(frag.text)} 중 ${JSON.stringify(frag.text[mid])} 가리기 → ${JSON.stringify(r)}`);
    assert.strictEqual(r.ok, true);
    assert.ok(!d.pageText(0).includes(frag.text), '가린 뒤에는 원래 조각 문자열이 없어야 함');
    const s = d.save();
    assert.ok(s.length > 0);
    d.close();
    const d2 = await open(s);
    assert.ok(!d2.pageText(0).includes(frag.text), '저장본에도 없음');
    d2.close();
    console.log('[회의록] 마스킹 저장·재열기 OK', s.length, 'bytes');

    // 회귀: Chromium 글자 조각의 부분 마스킹이 charmap 실패 없이 성공 (깨끗한 문서에서).
    // 객체 텍스트는 이제 그 객체가 그린 글자뿐이라 PDFium이 붙이던 뒤 공백("월 ")이 없다 — 공백 아닌 글자로 시작하는 조각이면 된다
    const d3 = await open(koBuf);
    const tr = d3.objects(0).find((o) => o.type === 'text' && /^\S/.test(o.text));
    const rr = d3.redact(0, tr.idx, 0, 1);
    assert.strictEqual(rr.ok, true, `뒤 공백 조각 부분 마스킹: ${JSON.stringify(rr)}`);
    console.log('[회의록] 뒤 공백 조각 부분 마스킹 OK');
    d3.close();
  }

  // --- P4/A1: 페이지를 JPEG로 내보내기 ---
  {
    const d = await open(src);
    const j = d.renderJpeg(0, 1, 85);
    assert.ok(j.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), 'JPEG SOI');
    assert.ok(j.subarray(-2).equals(Buffer.from([0xff, 0xd9])), 'JPEG EOI');
    const px = jpeg.decode(j);
    const { w, h } = d.pageSize(0);
    assert.strictEqual(px.width, Math.round(w), 'scale 1 → 페이지 폭(pt)과 같은 픽셀 폭');
    assert.strictEqual(px.height, Math.round(h));
    // withBitmap이 흰색으로 채우므로 여백은 흰 배경이어야 한다 (검은 배경으로 나오면 알파 처리 회귀)
    assert.ok(px.data[0] > 240 && px.data[1] > 240 && px.data[2] > 240, `왼쪽 위 모서리가 흰 배경 (${[...px.data.subarray(0, 3)]})`);
    const low = d.renderJpeg(0, 1, 40);
    assert.ok(low.length < j.length, `품질 40(${low.length}) < 85(${j.length})`);
    assert.strictEqual(jpeg.decode(d.renderJpeg(0, 2, 85)).width, Math.round(w * 2), 'scale 2');
    console.log('A1 renderJpeg OK', px.width + 'x' + px.height, `q40 ${low.length}B / q85 ${j.length}B / PNG ${(await d.render(0, 1)).length}B`);
    d.close();
  }

  // --- P4/A3: 병합 ---
  const koBuf2 = fs.existsSync(ko) ? fs.readFileSync(ko) : src;
  {
    const merged = await merge([src, koBuf2]);
    const d = await open(merged);
    assert.strictEqual(d.pageCount, 2, '병합 결과 2쪽');
    const a = await open(src), b = await open(koBuf2);
    assert.strictEqual(d.pageText(0), a.pageText(0), '1쪽 텍스트가 원본과 같음');
    assert.strictEqual(d.pageText(1), b.pageText(0), '2쪽 텍스트가 원본과 같음');
    a.close(); b.close(); d.close();
    console.log('A3 merge OK', merged.length, 'bytes');
    await assert.rejects(() => merge([src, Buffer.from('not a pdf at all')]), /2번째 파일을 열 수 없습니다/, '깨진 입력은 몇 번째인지 알려야 함');
    await assert.rejects(() => merge([]), /병합할 파일이 없습니다/);
  }

  // --- P4/A2: 페이지 삭제 (병합으로 3쪽을 만들어 시험) ---
  {
    const three = await merge([src, koBuf2, src]);
    const d = await open(three);
    assert.strictEqual(d.pageCount, 3);
    const t0 = d.pageText(0), t2 = d.pageText(2);
    assert.throws(() => d.deletePages([0, 1, 2]), /최소 한 장은 남겨야/, '전부 삭제는 거절');
    assert.deepStrictEqual(d.deletePages([7, -1]), { ok: false, removed: 0, pageCount: 3 }, '범위 밖은 무시');
    const r = d.deletePages([1, 1]); // 중복도 한 번만
    assert.deepStrictEqual(r, { ok: true, removed: 1, pageCount: 2 }, `deletePages: ${JSON.stringify(r)}`);
    const saved = d.save(); d.close();
    const d2 = await open(saved);
    assert.strictEqual(d2.pageCount, 2, '저장·재열기 후에도 2쪽');
    assert.strictEqual(d2.pageText(0), t0, '남은 1쪽 순서 유지');
    assert.strictEqual(d2.pageText(1), t2, '남은 2쪽 순서 유지');
    d2.close();
    console.log('A2 deletePages OK 3쪽 → 2쪽');
  }

  // --- P5/A1: 페이지 회전 ---
  {
    const d = await open(src);
    const { w: w0, h: h0, rotation: r0 } = d.pageSize(0);
    assert.strictEqual(r0, 0, '원본은 회전 0');
    const png0 = await d.render(0, 1);
    const dims = (b) => [b.readUInt32BE(16), b.readUInt32BE(20)]; // PNG IHDR: 폭·높이
    assert.deepStrictEqual(d.rotatePages([0], 90), { ok: true, changed: 1, rotations: [{ i: 0, rotation: 1 }] });
    const s1 = d.pageSize(0);
    assert.deepStrictEqual([s1.w, s1.h, s1.rotation], [h0, w0, 1], '회전 후 pageSize의 폭·높이가 뒤바뀐다');
    assert.deepStrictEqual(dims(await d.render(0, 1)), dims(png0).reverse(), '렌더 PNG의 폭·높이도 뒤바뀐다');
    assert.strictEqual(d.rotatePages([0], -90).rotations[0].rotation, 0, '−90으로 되돌아온다');
    assert.strictEqual(d.rotatePages([0], 360).changed, 0, '360의 배수는 아무것도 바꾸지 않는다');
    assert.throws(() => d.rotatePages([0], 45), /90의 배수/, '90의 배수가 아니면 거절');
    assert.deepStrictEqual(d.rotatePages([9], 90), { ok: false, changed: 0, rotations: [] }, '범위 밖은 무시');
    assert.strictEqual(d.rotatePages([0], 270).rotations[0].rotation, 3, '270 = 3단계');
    const saved = d.save(); d.close();
    const d2 = await open(saved);
    assert.strictEqual(d2.pageSize(0).rotation, 3, '저장·재열기 후에도 회전 유지');
    assert.deepStrictEqual([d2.pageSize(0).w, d2.pageSize(0).h], [h0, w0], '재열기 크기도 회전 반영');
    assert.ok(d2.pageText(0).startsWith('Retext PDF engine'), '회전해도 텍스트는 그대로');
    d2.close();
    console.log(`A1 rotatePages OK ${w0}x${h0} → ${s1.w}x${s1.h}, 저장·재열기 rotation 3 유지`);
  }

  // 시험용 다중 페이지: 각 쪽의 첫 줄을 바꿔 pageText로 순서를 구분할 수 있게 만든다
  const marked = async (text) => {
    const d = await open(src);
    assert.strictEqual(d.setText(0, 0, text).ok, true);
    const b = d.save(); d.close();
    return b;
  };

  // --- P5/A2: 페이지 순서 변경 ---
  {
    const three = await merge([src, koBuf2, await marked('PAGE MARKER THREE')]);
    const d = await open(three);
    assert.strictEqual(d.pageCount, 3);
    const t = [0, 1, 2].map((i) => d.pageText(i));
    assert.strictEqual(new Set(t).size, 3, '세 쪽의 텍스트가 서로 다름(순서 판정용)');
    assert.deepStrictEqual(d.reorderPages([2, 0, 1]), { ok: true, pageCount: 3 });
    assert.deepStrictEqual([d.pageText(0), d.pageText(1), d.pageText(2)], [t[2], t[0], t[1]], '[2,0,1] 순서');
    const saved = d.save(); d.close();
    const d2 = await open(saved);
    assert.deepStrictEqual([d2.pageText(0), d2.pageText(1), d2.pageText(2)], [t[2], t[0], t[1]], '저장·재열기 후에도 순서 유지');
    assert.deepStrictEqual(d2.reorderPages([0, 1, 2]), { ok: true, pageCount: 3 }, '항등 순열은 그대로');
    assert.throws(() => d2.reorderPages([0, 1]), /3개를 모두 지정/, '길이가 다르면 거절');
    assert.throws(() => d2.reorderPages([0, 1, 3]), /범위를 벗어났습니다/, '범위 밖은 거절');
    assert.throws(() => d2.reorderPages([0, 0, 1]), /중복/, '중복은 거절');
    d2.close();
    console.log('A2 reorderPages OK 3쪽 [2,0,1]');
  }

  // --- P5/A3: 페이지 추출 (새 문서, 원본 불변) ---
  {
    const four = await merge([src, koBuf2, await marked('PAGE MARKER THREE'), await marked('PAGE MARKER FOUR')]);
    const d = await open(four);
    assert.strictEqual(d.pageCount, 4);
    const bytes = d.extractPages([0, 3]);
    assert.ok(bytes.subarray(0, 5).equals(Buffer.from('%PDF-')), 'PDF 바이트');
    const e = await open(bytes);
    assert.strictEqual(e.pageCount, 2, '추출 결과 2쪽');
    assert.strictEqual(e.pageText(0), d.pageText(0), '추출 1쪽 = 원본 1쪽');
    assert.strictEqual(e.pageText(1), d.pageText(3), '추출 2쪽 = 원본 4쪽');
    e.close();
    assert.strictEqual(d.pageCount, 4, '원본 pageCount 그대로');
    const kOrig = await open(koBuf2);
    assert.strictEqual(d.pageText(1), kOrig.pageText(0), '원본 내용 그대로');
    kOrig.close();
    assert.throws(() => d.extractPages([]), /추출할 페이지/, '빈 목록 거절');
    assert.throws(() => d.extractPages([9, -1]), /추출할 페이지/, '범위 밖만 있으면 거절');
    const dup = await open(d.extractPages([2, 2]));
    assert.strictEqual(dup.pageCount, 2, '같은 쪽을 두 번 담을 수 있다');
    dup.close();
    d.close();
    console.log('A3 extractPages OK 4쪽 → [0,3] 2쪽', bytes.length, 'bytes');
  }

  // --- P5/A4: 텍스트 검색 ---
  {
    const d = await open(src);
    assert.deepStrictEqual(d.find(0, ''), [], '빈 질의는 빈 배열 (FindNext가 돌아오지 않으므로 호출 전에 거른다)');
    assert.deepStrictEqual(d.find(0, '없는말없는말'), [], '없는 말은 빈 배열');
    assert.strictEqual(d.find(0, 'Reader').length, 3, '"Reader" 3건');
    assert.strictEqual(d.find(0, 'reader').length, 3, '기본은 대소문자 무시');
    assert.strictEqual(d.find(0, 'reader', { matchCase: true }).length, 0, 'matchCase');
    assert.strictEqual(d.find(0, 'sam', { wholeWord: true }).length, 0, 'wholeWord');
    assert.strictEqual(d.find(0, 'PDF', { wholeWord: true }).length, 2, 'wholeWord로도 낱말은 찾는다');
    assert.strictEqual(d.find(0, 'Reader', { limit: 2 }).length, 2, 'limit');

    // 좌표계 확인: find의 rect는 charBoxes와 같은 PDF 좌표계여야 한다 (0번 객체 = 첫 줄)
    const hit = d.find(0, 'sample')[0];
    assert.deepStrictEqual([hit.start, hit.length], [25, 6]);
    assert.strictEqual(hit.rects.length, 1);
    const boxes = d.charBoxes(0, 0).slice(hit.start, hit.start + hit.length);
    assert.strictEqual(boxes.map((b) => b.ch).join(''), 'sample');
    const u = boxes.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }),
      { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    for (const k of ['x0', 'y0', 'x1', 'y1']) {
      assert.ok(Math.abs(u[k] - hit.rects[0][k]) < 0.01, `rect.${k} ${hit.rects[0][k]} ≈ charBoxes ${u[k]}`);
    }
    d.close();

    // 한글 (UTF-16LE로 넘어가는지)
    const k = await open(koBuf2);
    assert.strictEqual(k.find(0, '회의').length, 2, '"회의" 2건 (경영관리회의 · 회의록)');
    assert.strictEqual(k.find(0, '회의록').length, 1, '"회의록" 1건');
    const kh = k.find(0, '회의록')[0];
    assert.ok(kh.rects.length >= 1 && kh.rects.every((r) => r.x1 > r.x0 && r.y1 > r.y0), `rect 유효: ${JSON.stringify(kh.rects)}`);
    // 회전해도 검색 좌표는 회전 전 페이지 좌표계 그대로다 (엔진 rotatePages 주석의 근거)
    const before = JSON.stringify(k.find(0, '회의록'));
    k.rotatePages([0], 90);
    assert.strictEqual(JSON.stringify(k.find(0, '회의록')), before, '회전은 find rect를 바꾸지 않는다');
    k.close();
    console.log('A4 find OK 영문 3건 · 한글 "회의" 2건 / "회의록" 1건, rect가 charBoxes와 일치');
  }

  // --- P4/A4: 이미지 삽입 · 이동 · 크기 조절 ---
  {
    const d = await open(src);
    const before = d.objects(0).length;
    const box = { x: 50, y: 400, w: 100, h: 60 };
    const r = d.insertImage(0, { kind: 'rgba', data: solidRGBA(100, 60, [255, 0, 0]), width: 100, height: 60 }, box);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(d.objects(0).length, before + 1, '객체 수 +1');
    assert.strictEqual(d.objects(0)[r.idx].type, 'image', 'objects()에 image로 나타남');
    for (const [k, v] of [['x0', box.x], ['y0', box.y], ['x1', box.x + box.w], ['y1', box.y + box.h]]) {
      assert.ok(Math.abs(r.bounds[k] - v) <= 0.5, `bounds.${k} ${r.bounds[k]} ≈ ${v}`);
    }
    const color = d.sampleColor(0, { x0: box.x + 10, y0: box.y + 10, x1: box.x + 90, y1: box.y + 50 });
    assert.ok(color[0] > 230 && color[1] < 25 && color[2] < 25, `그 자리 색이 빨강: ${color}`);

    // move가 이미지에도 동작해야 한다 (드래그 이동)
    assert.deepStrictEqual(d.move(0, r.idx, 30, -20), { ok: true, moved: 1 });
    const moved = d.objects(0)[r.idx].bounds;
    assert.ok(Math.abs(moved.x0 - (box.x + 30)) <= 0.5 && Math.abs(moved.y0 - (box.y - 20)) <= 0.5, `move 후 bounds ${JSON.stringify(moved)}`);

    // 크기 조절 (행렬 재설정)
    const rz = d.resizeObject(0, r.idx, { x: 200, y: 200, w: 60, h: 36 });
    assert.ok(Math.abs(rz.bounds.x0 - 200) <= 0.5 && Math.abs(rz.bounds.x1 - 260) <= 0.5 && Math.abs(rz.bounds.y1 - 236) <= 0.5, `resize 후 ${JSON.stringify(rz.bounds)}`);

    const saved = d.save(); d.close();
    const d2 = await open(saved);
    const imgs = d2.objects(0).filter((o) => o.type === 'image');
    assert.strictEqual(imgs.length, 1, '저장·재열기 후에도 이미지 1개');
    assert.ok(Math.abs(imgs[0].bounds.x0 - 200) <= 0.5 && Math.abs(imgs[0].bounds.y0 - 200) <= 0.5, '재열기 bounds 유지');
    const c2 = d2.sampleColor(0, { x0: 205, y0: 205, x1: 255, y1: 231 });
    assert.ok(c2[0] > 230 && c2[1] < 25 && c2[2] < 25, `재열기 색이 빨강: ${c2}`);

    // --- P4/A5: imageStats ---
    const st = d2.imageStats(0);
    assert.strictEqual(st.length, 1);
    assert.strictEqual(st[0].idx, imgs[0].idx);
    assert.strictEqual(st[0].width, 100);
    assert.strictEqual(st[0].height, 60);
    assert.ok(st[0].bytes > 0, 'bytes > 0');
    assert.strictEqual(st[0].hasAlpha, false, '불투명 JPEG는 hasAlpha false');
    assert.strictEqual(st[0].filter, 'DCTDecode', 'JPEG 경로로 들어가야 함(용량 실측 근거)');
    assert.strictEqual(st[0].dpi, 120, '100px / (60pt/72) = 120dpi');
    console.log('A4/A5 insertImage·move·resize·imageStats OK', JSON.stringify(st[0].bounds), st[0].bytes, 'bytes');
    d2.close();

    // 잘못된 입력은 거절
    const d3 = await open(src);
    assert.throws(() => d3.insertImage(0, { kind: 'png', data: Buffer.from([1]) }, box), /지원하지 않는 이미지 형식/);
    assert.throws(() => d3.insertImage(0, { kind: 'jpeg', data: Buffer.from([1, 2, 3]) }, box), /JPEG 파일이 아닙니다/);
    assert.throws(() => d3.insertImage(0, { kind: 'rgba', data: solidRGBA(4, 4, [0, 0, 0]), width: 4, height: 4 }, { x: 0, y: 0, w: 0, h: 10 }), /0보다 커야/);
    d3.close();
  }

  // --- P4/A6: 다운샘플링 ---
  {
    // 큰 이미지가 든 시험 문서 (2000×1500 노이즈 = 360dpi)
    const d0 = await open(src);
    d0.insertImage(0, { kind: 'rgba', data: noiseRGBA(2000, 1500), width: 2000, height: 1500, quality: 90 }, { x: 36, y: 300, w: 400, h: 300 });
    const big = d0.save(); d0.close();

    const d = await open(big);
    const textBefore = d.objects(0).filter((o) => o.type === 'text').length, pageBefore = d.pageText(0);
    assert.strictEqual(d.imageStats(0)[0].dpi, 360, '시험 문서 이미지가 360dpi');
    const r = d.downsample({ maxDpi: 100 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.changed, 1, `이미지 1개 축소: ${JSON.stringify(r)}`);
    assert.ok(r.after < r.before, `after ${r.after} < before ${r.before}`);
    const st = d.imageStats(0);
    assert.ok(st[0].dpi <= 101, `축소 후 dpi ${st[0].dpi} ≤ 100(+오차)`);
    assert.strictEqual(d.objects(0).filter((o) => o.type === 'text').length, textBefore, '텍스트 객체 수 불변');
    assert.strictEqual(d.pageText(0), pageBefore, 'pageText 불변');
    const saved = d.save(); d.close();
    const d2 = await open(saved);
    assert.strictEqual(d2.pageText(0), pageBefore, '저장·재열기 후에도 pageText 불변');
    assert.ok(d2.imageStats(0)[0].dpi <= 101, '저장·재열기 후에도 dpi 유지');
    d2.close();
    console.log(`A6 downsample OK ${r.before} → ${r.after} bytes, 360dpi → ${st[0].dpi}dpi, 건너뜀 ${r.skipped.length}`);

    // 이미지가 없는 문서는 아무것도 바꾸지 않는다
    const d3 = await open(src);
    const r3 = d3.downsample();
    assert.deepStrictEqual([r3.ok, r3.changed, r3.skipped.length], [true, 0, 0], '이미지 없는 문서');
    d3.close();

    // 이미 낮은 해상도는 대상이 아니다 (건너뜀 목록에도 안 들어간다)
    const d4 = await open(big);
    const r4 = d4.downsample({ maxDpi: 400 });
    assert.deepStrictEqual([r4.changed, r4.skipped.length], [0, 0], `maxDpi 400에서는 손대지 않음: ${JSON.stringify(r4)}`);
    d4.close();
  }

  // --- P6/C5: 회전 페이지에서 이미지 삽입·크기 조절이 렌더 픽셀과 맞는가 ---
  // objects()/insertImage/resizeObject의 좌표는 **회전 전** 페이지 좌표계다(pdf-engine.js rotatePages 주석 참고).
  // 실측 2026-09-10: 회전 0·1·2·3 모두 아래 매핑으로 렌더 픽셀과 ±2.5px 안에서 일치 — 엔진 수정은 필요하지 않았다.
  //   rot0 화면=(x0, H−y1) · rot1=(y0, x0) · rot2=(W−x1, y0) · rot3=(H−y1, W−x1)   (W·H는 회전 전 페이지 크기)
  {
    const red = (w, h) => { const d = Buffer.alloc(w * h * 4); for (let i = 0; i < w * h; i++) { d[i * 4] = 255; d[i * 4 + 3] = 255; } return d; };
    const redBox = (raw) => { // 렌더 RGBA에서 빨간 픽셀의 경계 상자(장치 픽셀, 원점 좌상단)
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
      for (let y = 0; y < raw.h; y++) for (let x = 0; x < raw.w; x++) {
        const q = y * raw.stride + x * 4;
        if (raw.data[q] > 180 && raw.data[q + 1] < 80 && raw.data[q + 2] < 80) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
      return n ? { x0, y0, x1: x1 + 1, y1: y1 + 1 } : null;
    };
    const expectDevice = (b, rot, W, H) => ({
      0: { x0: b.x0, y0: H - b.y1, x1: b.x1, y1: H - b.y0 },
      1: { x0: b.y0, y0: b.x0, x1: b.y1, y1: b.x1 },
      2: { x0: W - b.x1, y0: b.y0, x1: W - b.x0, y1: b.y1 },
      3: { x0: H - b.y1, y0: W - b.x1, x1: H - b.y0, y1: W - b.x0 },
    }[rot]);
    for (const rot of [0, 1, 2, 3]) {
      const d = await open(src);
      if (rot) d.rotatePages([0], 90 * rot);
      const size = d.pageSize(0);
      assert.strictEqual(size.rotation, rot, `pageSize.rotation = ${rot}`);
      const W = rot % 2 ? size.h : size.w, H = rot % 2 ? size.w : size.h; // 회전 전 크기
      const ins = d.insertImage(0, { kind: 'rgba', data: red(120, 90), width: 120, height: 90 }, { x: 100, y: 200, w: 120, h: 90 });
      assert.ok(Math.abs(ins.bounds.x0 - 100) <= 0.5 && Math.abs(ins.bounds.y0 - 200) <= 0.5,
        `회전 ${rot}: 삽입 bounds는 회전 전 좌표 ${JSON.stringify(ins.bounds)}`);
      const rz = d.resizeObject(0, ins.idx, { x: 100, y: 200, w: 180, h: 135 }); // 종횡비 4:3 유지
      assert.ok(Math.abs((rz.bounds.x1 - rz.bounds.x0) - 180) <= 0.5 && Math.abs((rz.bounds.y1 - rz.bounds.y0) - 135) <= 0.5,
        `회전 ${rot}: 크기 조절 ${JSON.stringify(rz.bounds)}`);
      const got = redBox(d._renderRaw(0, 1)), exp = expectDevice(rz.bounds, rot, W, H);
      assert.ok(got, `회전 ${rot}: 렌더에 빨간 이미지가 보인다`);
      for (const k of ['x0', 'y0', 'x1', 'y1']) {
        assert.ok(Math.abs(got[k] - exp[k]) <= 2.5, `회전 ${rot}: 렌더 ${k} ${got[k]} ≈ 기대 ${exp[k].toFixed(1)}`);
      }
      d.close();
    }
    console.log('C5 회전 0·1·2·3 이미지 삽입·크기 조절 ↔ 렌더 픽셀 일치 OK');
  }

  // --- batch: 한 쪽을 여러 번 고쳐도 콘텐츠 스트림은 한 번만 다시 쓴다 (GenerateContent 고아 스트림으로 파일이 불던 회귀) ---
  {
    const paths = [];
    for (let k = 0; k < 4000; k++) paths.push(`${(k % 80) * 7} ${Math.floor(k / 80) * 7} 3 3 re f`);
    const frags = [];
    for (let k = 0; k < 48; k++) frags.push(`BT /F1 8 Tf ${10 + k * 8} 380 Td (w${k % 10}) Tj ET`);
    const base = mkPdf({ content: `0 0 1 rg\n${paths.join('\n')}\n0 g\n${frags.join('\n')}` });
    const editAll = (d, tag) => d.objects(0).filter((o) => o.type === 'text').forEach((o) => assert.ok(d.setText(0, o.idx, tag).ok));
    const d0 = await open(base);
    editAll(d0, 'xx');
    const loose = d0.save().length; d0.close();
    let bytes = base; const sizes = [];
    for (let n = 0; n < 5; n++) { // 편집 48건 → 저장 → 재열기, 다섯 번
      const d = await open(bytes);
      const r = d.batch(() => {
        editAll(d, `e${n}`);
        // batch 안에서도 객체 목록·텍스트 페이지·렌더는 메모리의 페이지 객체로 동작한다(다시 쓴 스트림이 필요 없다)
        assert.ok(d.objects(0).filter((o) => o.type === 'text').every((o) => o.text === `e${n}`), 'batch 안 objects()에 편집 반영');
        assert.ok(d.pageText(0).includes(`e${n}`), 'batch 안 pageText()에 편집 반영');
        d.batch(() => d.addRect(0, { x0: 300, y0: 300, x1: 340, y1: 330 }, [0, 0, 0, 255])); // 중첩 batch
        const c = d.sampleColor(0, { x0: 305, y0: 305, x1: 335, y1: 325 });
        assert.ok(c.slice(0, 3).every((v) => v < 30), `batch 안 렌더에 가림 상자 반영: ${c}`);
        return 'done';
      });
      assert.strictEqual(r, 'done', 'batch는 fn의 반환값을 돌려준다');
      bytes = d.save(); d.close(); sizes.push(bytes.length);
    }
    console.log(`batch: 원본 ${base.length}B, batch 없이 48건 ${loose}B, batch 5회 저장·재열기 ${sizes.join(' → ')}B`);
    assert.ok(sizes[0] < base.length * 1.3, `batch 편집 1회 증가가 작아야 함 (${base.length} → ${sizes[0]})`);
    assert.ok(sizes[4] < sizes[0] * 1.1, `저장·재열기를 반복해도 크기가 그대로 (${sizes.join(', ')})`);
    // 예외가 나도 가장 바깥 batch가 끝나면 재생성되고, 저장본에 편집이 남는다
    const d = await open(base);
    assert.throws(() => d.batch(() => { d.setText(0, d.objects(0).find((o) => o.type === 'text').idx, 'thrown'); throw new Error('boom'); }), /boom/);
    const re = await open(d.save()); d.close();
    assert.ok(re.pageText(0).includes('thrown'), '예외 뒤에도 편집이 저장된다');
    re.close();
  }

  // --- redact: 겹쳐 그린 사본(가짜 굵게·그림자)도 함께 지운다 ---
  {
    const twin = 'BT /F1 12 Tf 50 300 Td (SECRET keep) Tj ET\nBT /F1 12 Tf 50 300 Td (SECRET keep) Tj ET';
    const d = await open(mkPdf({ content: twin }));
    const before = d.objects(0);
    assert.deepStrictEqual(before.map((o) => o.text), ['SECRET keep', ''], '사본은 텍스트 페이지에서 중복으로 빠진다');
    assert.strictEqual(d.charBoxes(0, 1).length, 0);
    const r = d.redact(0, 0, 0, 6);
    assert.ok(r.ok && r.rects.length === 1 && r.inserted === -1 && r.twins === 1, `사본 포함 가리기: ${JSON.stringify(r)}`);
    assert.ok(!d.pageText(0).includes('SECRET'));
    const re = await open(d.save()); d.close();
    const pt = re.pageText(0);
    assert.ok(!pt.includes('SECRET') && !/S\s*E\s*C\s*R/.test(pt), `저장·재열기 뒤 사본에서도 지운 글자가 안 나와야 함: ${JSON.stringify(pt)}`);
    assert.ok(pt.includes('keep'), '뒷부분은 남는다');
    re.close();
    // 그림자가 대상보다 앞 인덱스에 있고 사이에 다른 객체가 끼어 중복으로 안 빠지면(둘 다 같은 텍스트로 읽힘):
    // 사본에서도 같은 글자만 빠지고 객체 번호는 하나도 밀리지 않는다
    const mid = [0, 1, 2, 3, 4].map((k) => `BT /F1 12 Tf 50 ${100 + k * 14} Td (other${k}) Tj ET`).join('\n');
    const d2 = await open(mkPdf({ content: `BT /F1 12 Tf 51 299.5 Td (SECRET keep) Tj ET\n${mid}\nBT /F1 12 Tf 50 300 Td (SECRET keep) Tj ET` }));
    assert.deepStrictEqual([d2.objects(0)[0].text, d2.objects(0)[6].text], ['SECRET keep', 'SECRET keep'], '둘 다 읽히는 그림자');
    const r2 = d2.redact(0, 6, 0, 6, [0, 0, 0, 255]);
    assert.ok(r2.ok && r2.twins === 1 && r2.inserted === -1, `앞쪽 사본: ${JSON.stringify(r2)}`);
    const o2 = d2.objects(0).map((o) => (o.text || '').trim());
    assert.deepStrictEqual(o2.slice(1, 6), ['other0', 'other1', 'other2', 'other3', 'other4'], '번호 그대로');
    assert.ok([o2[0], o2[6]].includes('keep') && [o2[0], o2[6]].every((t) => t === 'keep' || t === ''), `두 겹 모두 뒷부분만: ${JSON.stringify(o2)}`);
    const re2 = await open(d2.save()); d2.close();
    assert.ok(!re2.pageText(0).includes('SECRET'), '저장 뒤 앞쪽 사본에서도 지운 글자 없음');
    re2.close();
    console.log('redact 사본 처리 OK', JSON.stringify(r));
  }

  // --- redact: 뒷부분 객체가 원래 객체의 그리기 방식(투명 모드 3)·그룹·폰트 마크를 이어받는다 ---
  {
    const d = await open(mkPdf({ content: 'BT 3 Tr /F1 12 Tf 50 300 Td (SECRET keep) Tj ET' }));
    d.setGroup(0, [0], 'gTest');
    const r = d.redact(0, 0, 0, 6);
    assert.ok(r.ok, JSON.stringify(r));
    const suf = d.objects(0)[0];
    assert.strictEqual(suf.text.trim(), 'keep');
    assert.strictEqual(suf.renderMode, 3, '투명 OCR 글자의 뒷부분은 계속 투명');
    assert.strictEqual(suf.group, 'gTest', '그룹 마크 유지');
    const re = await open(d.save()); d.close();
    const suf2 = re.objects(0).find((o) => (o.text || '').trim() === 'keep');
    assert.ok(suf2 && suf2.renderMode === 3 && suf2.hidden, '저장·재열기 뒤에도 투명');
    re.close();
    console.log('redact 뒷부분 스타일 유지 OK');
  }

  // --- 4.0.1 redact 덮개 높이: 글자 상자가 아니라 줄 높이(lineBand). draw:false는 그리지 않고 영역·줄 정보만 돌려준다 ---
  {
    const d = await open(fs.readFileSync(path.join(WS, '독서모임_안내.pdf')));
    const objs = d.objects(0), dash = objs.find((o) => o.text === '-');
    const same = (t) => objs.find((o) => o.text === t && Math.abs(o.origin.y - dash.origin.y) < 0.1);
    const zero = same('0'), five = same('5'), masks0 = objs.filter((o) => o.mask).length;
    assert.ok(dash.bounds.y1 - dash.bounds.y0 < 1 && zero.bounds.y1 - zero.bounds.y0 > 8, '하이픈 글자 상자는 얇고 숫자는 굵다(시험 전제)');
    const band = d.lineBand(0, dash, objs), em = dash.size * dash.matrix[3];
    assert.ok(band && Math.abs(band.y - dash.origin.y) < 0.01 && band.y0 <= band.y - 0.25 * em && band.y1 >= band.y + 0.85 * em, `줄 높이: ${JSON.stringify(band)}`);
    // 인덱스가 밀리지 않게 뒤에서부터(하이픈 → 0)
    const a = d.redact(0, dash.idx, 0, 1, undefined, { draw: false }), b = d.redact(0, zero.idx, 0, 1, undefined, { draw: false });
    assert.ok(a.ok && b.ok && a.line && b.line, JSON.stringify([a, b]));
    assert.strictEqual(d.objects(0).filter((o) => o.mask).length, masks0, 'draw:false는 덮개를 그리지 않는다');
    const h = (r) => r.rects[0].y1 - r.rects[0].y0;
    assert.ok(Math.abs(h(a) - h(b)) < 0.01 && Math.abs(a.rects[0].y0 - band.y0) < 0.01, `하이픈·숫자 덮개 높이가 같다: ${h(a)} / ${h(b)}`);
    assert.deepStrictEqual([d.objects(0)[dash.idx].text.trim(), d.objects(0)[zero.idx].text.trim()], ['', ''], '글자는 그대로 지워진다');
    const c = d.redact(0, five.idx, 0, 1); // 기본: 줄 높이 덮개를 그린다
    assert.ok(c.ok && Math.abs(h(c) - h(a)) < 0.01, `기본 redact 덮개도 같은 높이: ${h(c)}`);
    assert.strictEqual(d.objects(0).filter((o) => o.mask).length, masks0 + 1, '기본 redact는 덮개 1개');
    d.close();
    // 회전 글자는 줄 정보 없음(호출한 쪽이 글자 상자 그대로 덮는다)
    const rot = await open(mkPdf({ content: 'BT /F1 12 Tf 0 1 -1 0 100 100 Tm (ROT) Tj ET' }));
    assert.strictEqual(rot.lineBand(0, rot.objects(0)[0]), null, '회전 글자는 lineBand null');
    rot.close();
    console.log(`redact 줄 높이 덮개 OK — 하이픈 글자 상자 ${(dash.bounds.y1 - dash.bounds.y0).toFixed(2)}pt → 덮개 ${h(a).toFixed(2)}pt`);
  }

  // --- 픽셀 샘플링: /Rotate·CropBox가 있어도 같은 페이지 좌표의 색을 읽는다 ---
  {
    const content = '1 0 0 rg 150 150 60 40 re f\n0 0 1 rg 230 260 30 30 re f\n0 g BT /F1 14 Tf 60 330 Td (INK) Tj ET';
    for (const extra of ['', '/CropBox [100 100 300 340]', '/Rotate 90', '/CropBox [100 100 300 340] /Rotate 90', '/Rotate 180', '/Rotate 270 /CropBox [40 100 330 360]']) {
      const d = await open(mkPdf({ content, pageExtra: extra }));
      const red = d.sampleColor(0, { x0: 160, y0: 160, x1: 200, y1: 180 });
      const blue = d.sampleColor(0, { x0: 235, y0: 265, x1: 255, y1: 285 });
      const ink = d.sampleInk(0, { x0: 140, y0: 140, x1: 230, y1: 200 }); // 흰 배경이 다수, 빨강이 소수
      assert.deepStrictEqual([red, blue, ink], [[255, 0, 0, 255], [0, 0, 255, 255], [255, 0, 0, 255]], `${extra || '기본'}: 빨강·파랑·잉크`);
      if (!/CropBox/.test(extra)) { // 글자 잉크 구간: 글자 상자를 씨앗으로 넓은 범위에서 찾아도 글자 폭으로 좁혀진다
        const t = d.objects(0).find((o) => o.type === 'text').bounds;
        const e = d._inkExtent(0, { x0: t.x0 - 40, y0: t.y0, x1: t.x1 + 40, y1: t.y1 }, t);
        assert.ok(Math.abs(e.x0 - t.x0) < 3 && Math.abs(e.x1 - t.x1) < 3, `${extra || '기본'}: 잉크 구간 ${e.x0.toFixed(1)}–${e.x1.toFixed(1)} ≈ 글자 ${t.x0.toFixed(1)}–${t.x1.toFixed(1)}`);
      }
      d.close();
    }
    console.log('회전·CropBox 픽셀 샘플링 OK');
  }

  // --- fitText shrink: 기울임(c≠0) 글자는 a·b·c·d를 함께 줄여 모양을 유지한다 ---
  {
    const d = await open(mkPdf({ content: 'BT /F1 12 Tf 1 0 0.3 1 50 300 Tm (Slanted text that is long) Tj ET', w: 600 }));
    const r = d.fitText(0, 0, 'Slanted text that is quite a bit longer now', 120, 'shrink');
    const o = d.objects(0)[0], [, b, c, dd] = o.matrix;
    assert.ok(r.ok && r.scaled < 1, JSON.stringify(r));
    assert.ok(Math.abs(c / dd - 0.3) < 0.01 && Math.abs(b) < 0.01, `기울기 유지: c/d ${(c / dd).toFixed(3)}`);
    assert.ok(o.bounds.x1 - o.bounds.x0 <= 125, `폭 ${(o.bounds.x1 - o.bounds.x0).toFixed(1)} ≤ 120`);
    d.close();
    console.log('fitText shrink 기울임 유지 OK');
  }

  // --- fitText wrap: 줄이 50개를 넘어도 남은 글을 버리지 않는다 ---
  {
    const d = await open(mkPdf({ content: 'BT /F1 10 Tf 20 380 Td (start) Tj ET', w: 600 }));
    const words = Array.from({ length: 60 }, (_, k) => `w${k}`).join(' ');
    const r = d.fitText(0, 0, words, 20, 'wrap'); // 한 줄에 낱말 하나 → 60줄이 필요하다
    assert.ok(r.ok && r.wrapped === 51, `50번 자른 뒤 남은 글은 한 줄로: ${r.wrapped}`);
    const objs = d.objects(0);
    assert.strictEqual(r.lineIdxs.map((k) => objs[k].text).join(' '), words, 'wrap: 50줄 넘게 잘려도 글자 손실 없음');
    d.close();
    console.log('fitText wrap 50줄 초과 OK', r.wrapped, '줄');
    // 뒤 줄(한글) 때문에 대체 글꼴로 바뀌어도, 넓은 글자·좁은 글자가 섞여도 최종 줄은 maxWidth 안 (전에는 5–28% 넘쳤다)
    if (process.platform === 'win32') {
      for (const [mode, t] of [['shrink', 'Latin words that are fairly long here and more\n가나'], ['wrap', 'Latin words that are fairly long here and more\n가나'],
        ['wrap', 'abc 가나다라마바사아자차카타파하 iii jjj lll 가나다라마바사 ttt 가나다라마바사아자차카타']]) {
        const d3 = await open(src);
        const r3 = d3.fitText(0, 5, t, 120, mode), o3 = d3.objects(0);
        const widths = (r3.lineIdxs || [5]).map((k) => o3[k].bounds.x1 - o3[k].bounds.x0);
        assert.ok(r3.ok && widths.every((w) => w <= 120 * 1.02), `${mode}: 줄 폭 ${widths.map((w) => w.toFixed(0))} ≤ 120`);
        d3.close();
      }
    }
  }

  // --- find: NUL이 섞인 질의도 멈추지 않는다 ---
  {
    const d = await open(src);
    assert.deepStrictEqual(d.find(0, '\u0000'), [], 'NUL만 있으면 빈 질의');
    assert.strictEqual(d.find(0, '\u0000Reader').length, 3, 'NUL을 빼고 찾는다');
    d.close();
    console.log('find NUL OK');
  }

  // --- 글꼴에 없는 글자: 실패 이유를 알려 준다 ---
  {
    const d = await open(src);
    const r = d.setText(0, 0, 'emoji \u{1F600}');
    assert.ok(!r.ok && /대체 글꼴/.test(r.reason || ''), `실패 이유: ${JSON.stringify(r)}`);
    d.close();
  }

  // ── P7: 암호 PDF · 쪽 작업 · 쪽 번호 · 글상자 · 투명 이미지 ─────────────────
  const { buildPdf } = require('./pdf-test-fixtures');
  const pageTexts = (d) => Array.from({ length: d.pageCount }, (_, i) => d.pageText(i));
  // 렌더 비트맵(보이는 방향)에서 흰색이 아닌 픽셀의 범위 — 쪽 번호·글상자가 보이는 자리를 잰다
  const inkBox = (d, i) => {
    const r = d._renderRaw(i, 1);
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      const p = y * r.stride + x * 4;
      if (r.data[p] + r.data[p + 1] + r.data[p + 2] < 600) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
    return { x0, y0, x1, y1, w: r.w, h: r.h };
  };

  // --- 암호 PDF: 여는 암호(틀림/없음 구분) · 소유자 암호만(권한 제한) · 저장하면 암호가 풀린다 ---
  {
    const locked = buildPdf({ pages: [{}, { w: 600, h: 300 }], encrypt: { user: 'pw1234', owner: 'own', P: -4 } });
    await assert.rejects(open(locked), (e) => e.code === 'PASSWORD_REQUIRED' && /암호/.test(e.message), '암호 없이 열면 PASSWORD_REQUIRED');
    await assert.rejects(open(locked, 'nope'), (e) => e.code === 'PASSWORD_WRONG', '틀린 암호면 PASSWORD_WRONG');
    const d = await open(locked, 'pw1234');
    assert.deepStrictEqual(d.security, { encrypted: true, openPassword: true, restricted: false });
    assert.deepStrictEqual(pageTexts(d), ['Page 1', 'Page 2']);
    assert.strictEqual(d.setText(0, 0, 'Unlocked edit').ok, true);
    const saved = d.save();
    d.close();
    const d2 = await open(saved); // 암호 없이 열린다
    assert.deepStrictEqual(d2.security, { encrypted: false, openPassword: false, restricted: false }, '저장본은 암호가 풀린 문서');
    assert.deepStrictEqual(pageTexts(d2), ['Unlocked edit', 'Page 2'], '내용 그대로');
    assert.deepStrictEqual([d2.pageSize(1).w, d2.pageSize(1).h], [600, 300]);
    d2.close();
    const byOwner = await open(locked, 'own');
    assert.deepStrictEqual(byOwner.security, { encrypted: true, openPassword: true, restricted: false }, '소유자 암호로 열어도 여는 암호가 필요한 문서');
    byOwner.close();

    const restricted = buildPdf({ pages: [{}], encrypt: { user: '', owner: 'own', P: -3904 } }); // 인쇄·복사·수정 금지
    const r = await open(restricted); // 빈 암호로 열린다(PDFium 기본 동작 유지)
    assert.deepStrictEqual(r.security, { encrypted: true, openPassword: false, restricted: true });
    assert.strictEqual(r.setText(0, 0, 'Edited').ok, true);
    const rs = r.save(); r.close();
    const r2 = await open(rs);
    assert.deepStrictEqual([r2.security.encrypted, r2.security.restricted, r2.pageText(0)], [false, false, 'Edited'], '권한 제한도 풀려 저장된다');
    r2.close();
    await assert.rejects(merge([buildPdf({ pages: [{}] }), locked]), /암호/, '병합: 암호 걸린 파일은 거절');
    console.log('암호 PDF OK');
  }

  // --- 빈 쪽 끼우기 · 복제 · 다른 PDF 끼우기 · 떨어진 여러 쪽 순서 변경 ---
  {
    const d = await open(buildPdf({ pages: [{}, { w: 600, h: 300 }, {}] }));
    let r = d.insertBlankPage(2); // 크기를 안 주면 옆 쪽(1쪽, 600×300)
    assert.deepStrictEqual([r.ok, r.at, r.pageCount], [true, 2, 4]);
    assert.deepStrictEqual([d.pageSize(2).w, d.pageSize(2).h], [600, 300]);
    r = d.insertBlankPage(0, 100, 200);
    assert.deepStrictEqual([d.pageSize(0).w, d.pageSize(0).h, d.pageCount], [100, 200, 5]);
    assert.throws(() => d.insertBlankPage(0, 0.5, 100), /쪽 크기/);
    assert.deepStrictEqual(pageTexts(d), ['', 'Page 1', 'Page 2', '', 'Page 3']);
    const d2 = await open(d.save()); d.close();
    assert.deepStrictEqual([d2.pageCount, d2.pageSize(3).w, d2.pageSize(3).h], [5, 600, 300], '저장·재열기 뒤에도 그대로');
    d2.close();
  }
  {
    const d = await open(buildPdf({ pages: [{}, {}, {}] }));
    const r = d.duplicatePages([2, 0, 0, 9]); // 중복·범위 밖은 무시
    assert.deepStrictEqual([r.ok, r.pages, r.pageCount], [true, [1, 4], 5], '사본은 원래 쪽 바로 뒤');
    assert.deepStrictEqual(pageTexts(d), ['Page 1', 'Page 1', 'Page 2', 'Page 3', 'Page 3']);
    // 사본을 고쳐도 원본은 그대로(콘텐츠 스트림을 함께 쓰지 않는다)
    const ti = d.objects(1).findIndex((o) => o.type === 'text');
    assert.strictEqual(d.setText(1, ti, 'Copy edited').ok, true);
    const d2 = await open(d.save()); d.close();
    assert.deepStrictEqual(pageTexts(d2), ['Page 1', 'Copy edited', 'Page 2', 'Page 3', 'Page 3']);
    assert.deepStrictEqual(d2.duplicatePages([]), { ok: false, pages: [], pageCount: 5 });
    d2.close();
  }
  {
    const d = await open(buildPdf({ pages: [{}, {}, {}] }));
    const other = buildPdf({ pages: [{ content: 'BT /F1 20 Tf 40 40 Td (Other A) Tj ET' }, { w: 500, h: 250, content: 'BT /F1 20 Tf 40 40 Td (Other B) Tj ET' }] });
    const r = d.insertPdf(1, other);
    assert.deepStrictEqual([r.ok, r.at, r.inserted, r.pageCount], [true, 1, 2, 5]);
    assert.deepStrictEqual(pageTexts(d), ['Page 1', 'Other A', 'Other B', 'Page 2', 'Page 3']);
    const locked = buildPdf({ pages: [{}], encrypt: { user: 'x', owner: 'y', P: -4 } });
    assert.throws(() => d.insertPdf(0, locked), (e) => e.code === 'SOURCE_ENCRYPTED' && /암호/.test(e.message));
    assert.strictEqual(d.pageCount, 5, '거절하면 쪽 수 그대로');
    const restricted = buildPdf({ pages: [{ content: 'BT /F1 20 Tf 40 40 Td (Restricted) Tj ET' }], encrypt: { user: '', owner: 'y', P: -3904 } });
    d.insertPdf(5, restricted); // 권한만 걸린 문서는 빈 암호로 열려 들어간다
    const d2 = await open(d.save()); d.close(); // 원본 버퍼는 이미 0xAB로 덮였다 — 가져온 객체가 복사본이어야 통과
    assert.deepStrictEqual(pageTexts(d2), ['Page 1', 'Other A', 'Other B', 'Page 2', 'Page 3', 'Restricted']);
    assert.deepStrictEqual([d2.pageSize(2).w, d2.pageSize(2).h], [500, 250]);
    // 떨어진 두 쪽(1·3)을 맨 앞으로: 전체 순서 배열 하나로 된다
    d2.reorderPages([1, 3, 0, 2, 4, 5]);
    assert.deepStrictEqual(pageTexts(d2), ['Other A', 'Page 2', 'Page 1', 'Other B', 'Page 3', 'Restricted']);
    d2.close();
    console.log('쪽 끼우기·복제·PDF 끼우기·순서 변경 OK');
  }

  // --- 쪽 번호: 형식·위치·회전·CropBox·다시 매기기·지우기 ---
  if (process.platform === 'win32') { // 숫자 글꼴은 맑은 고딕(대체 글꼴)
    const blank = ' ';
    const d = await open(buildPdf({ pages: [
      { w: 400, h: 600, content: blank }, { w: 400, h: 600, content: blank, extra: '/Rotate 90' }, { w: 600, h: 400, content: blank },
      { w: 400, h: 600, content: blank, extra: '/CropBox [50 50 350 550]' }, { w: 400, h: 600, content: blank, extra: '/Rotate 180' },
      { w: 400, h: 600, content: blank, extra: '/Rotate 270' },
    ] }));
    let r = d.addPageNumbers({ format: 'n/N', size: 12, margin: 24 });
    assert.deepStrictEqual([r.ok, r.numbered, r.removed, r.last], [true, 6, 0, 6]);
    for (let i = 0; i < 6; i++) {
      const b = inkBox(d, i), cx = (b.x0 + b.x1) / 2;
      assert.ok(Math.abs(cx - b.w / 2) < 3, `${i}쪽: 보이는 가운데 (${cx} / ${b.w / 2})`);
      assert.ok(b.y1 <= b.h - 24 + 3 && b.y1 >= b.h - 24 - 4 && b.y0 > b.h - 24 - 16, `${i}쪽: 보이는 아래 여백 24pt 위 (${b.y0}~${b.y1} / ${b.h})`);
      assert.ok(b.x1 - b.x0 > b.y1 - b.y0, `${i}쪽: 글자가 가로로 놓였다(똑바로)`);
      assert.match(d.pageText(i), new RegExp(`${i + 1}\\s*/\\s*6`));
    }
    assert.strictEqual(inkBox(d, 3).w, 300, 'CropBox 기준 쪽');
    // 다시 매기면 바뀌고 쌓이지 않는다 / 표지 건너뛰기·시작 번호·오른쪽 위·한국어 형식·색
    r = d.addPageNumbers({ format: 'ko', position: 'top-right', skipFirst: true, startAt: 5, color: '#ff0000', margin: 30 });
    assert.deepStrictEqual([r.numbered, r.removed, r.last], [5, 6, 9]);
    const nums = (dd) => Array.from({ length: dd.pageCount }, (_, i) => dd.objects(i).filter((o) => o.pageNum).map((o) => o.text));
    assert.deepStrictEqual(nums(d), [[], ['5쪽'], ['6쪽'], ['7쪽'], ['8쪽'], ['9쪽']]);
    const top = inkBox(d, 2);
    assert.ok(top.y0 >= 30 - 3 && top.y0 < 30 + 4 && top.x1 <= top.w - 30 + 2 && top.x1 > top.w - 30 - 4, `오른쪽 위 여백 30 (${JSON.stringify(top)})`);
    assert.deepStrictEqual(d.objects(2).find((o) => o.pageNum).color, [255, 0, 0, 255]);
    const d2 = await open(d.save()); d.close();
    assert.deepStrictEqual(nums(d2), [[], ['5쪽'], ['6쪽'], ['7쪽'], ['8쪽'], ['9쪽']], '마크가 저장 뒤에도 남는다');
    d2.addPageNumbers({ format: 'dash' });
    assert.deepStrictEqual(nums(d2).flat(), ['- 1 -', '- 2 -', '- 3 -', '- 4 -', '- 5 -', '- 6 -'], '저장본에서 다시 매겨도 하나씩');
    assert.deepStrictEqual(d2.removePageNumbers(), { ok: true, removed: 6 });
    assert.deepStrictEqual(nums(d2).flat(), []);
    assert.deepStrictEqual(d2.removePageNumbers(), { ok: false, removed: 0 });
    assert.throws(() => d2.addPageNumbers({ format: 'roman' }), /형식/);
    assert.throws(() => d2.addPageNumbers({ position: 'middle' }), /위치/);
    d2.close();
    console.log('쪽 번호 OK');
  }

  // --- 글상자: 한글 여러 줄 · 색 · 줄 편집 · 회전 쪽 ---
  if (process.platform === 'win32') {
    const d = await open(buildPdf({ pages: [{ w: 400, h: 400, content: ' ' }, { w: 400, h: 600, content: ' ', extra: '/Rotate 90' }] }));
    const r = d.addTextBox(0, { x: 50, y: 300, text: '안녕하세요 글상자\nsecond line', size: 14, color: '#0000ff' });
    assert.ok(r.ok && r.idxs.length === 2 && r.group, JSON.stringify(r));
    const objs = d.objects(0), [a, b] = r.idxs.map((k) => objs[k]);
    assert.deepStrictEqual([a.text, b.text], ['안녕하세요 글상자', 'second line']);
    assert.deepStrictEqual([a.group, a.color], [r.group, [0, 0, 255, 255]]);
    assert.ok(Math.abs(a.bounds.x0 - 50) < 3 && a.bounds.y1 <= 300 + 1 && a.bounds.y1 > 300 - 14, `첫 줄 상자 ${JSON.stringify(a.bounds)}`);
    assert.ok(Math.abs((a.origin.y - b.origin.y) - 17.5) < 0.01, '행간 1.25배');
    // 기존 줄 편집 흐름으로 고칠 수 있다
    assert.strictEqual(d.setText(0, r.idx, '고친 글상자').ok, true);
    assert.strictEqual(d.objects(0)[r.idx].text, '고친 글상자');
    // 회전 쪽: (x, y)가 보이는 상자의 왼쪽 위 — 보이는 방향으로 오른쪽으로 쓴다
    const rr = d.addTextBox(1, { x: 100, y: 100, text: 'Rotated text', size: 20 });
    const ink = inkBox(d, 1);
    assert.ok(Math.abs(ink.x0 - 100) < 4 && ink.y0 >= 100 && ink.y0 < 100 + 8 && ink.x1 - ink.x0 > 3 * (ink.y1 - ink.y0), `회전 쪽 글상자 ${JSON.stringify(ink)}`);
    assert.throws(() => d.addTextBox(0, { x: 0, y: 0, text: '  ' }), /글상자 내용/);
    assert.throws(() => d.addTextBox(0, { x: 0, y: 0, text: 'emoji \u{1F600}' }), /대체 글꼴/);
    const d2 = await open(d.save()); d.close();
    assert.deepStrictEqual(d2.objects(0).filter((o) => o.type === 'text').map((o) => o.text), ['고친 글상자', 'second line']);
    assert.strictEqual(d2.objects(1)[rr.idx].text, 'Rotated text');
    d2.close();
    console.log('글상자 OK');
  }

  // --- 체크 표시(홈 [체크]): 기호 글꼴로 ✔·✓, 누른 자리가 가운데, 다시 누르면 지움, 회전 쪽도 똑바로, 저장 뒤에도 글자 ---
  if (process.platform === 'win32') {
    const d = await open(buildPdf({ pages: [{ w: 400, h: 400, content: ' ' }, { w: 400, h: 600, content: ' ', extra: '/Rotate 90' }] }));
    const center = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const a = d.toggleCheck(0, { x: 120, y: 200 });
    assert.ok(a.ok && a.action === 'added' && a.glyph === '✔', JSON.stringify(a));
    const ao = d.objects(0)[a.idx];
    assert.strictEqual(ao.text, '✔');
    assert.ok(center(ao.bounds).every((v, k) => Math.abs(v - [120, 200][k]) < 0.5), `체크 가운데 ${JSON.stringify(ao.bounds)}`);
    assert.ok(Math.abs(ao.size - 14) < 0.01, '기본 14pt');
    const b = d.toggleCheck(0, { x: 250, y: 200, glyph: '✓', size: 20, color: '#0000ff' });
    const bo = d.objects(0)[b.idx];
    assert.deepStrictEqual([bo.text, bo.color], ['✓', [0, 0, 255, 255]]);
    assert.strictEqual(d.toggleCheck(0, { x: 120.5, y: 199 }).action, 'removed', '찍힌 체크를 누르면 지운다');
    assert.deepStrictEqual(d.objects(0).filter((o) => o.type === 'text').map((o) => o.text), ['✓']);
    assert.strictEqual(d.toggleCheck(0, { x: 120, y: 200 }).action, 'added', '지운 자리를 다시 누르면 다시 찍는다');
    const r = d.toggleCheck(1, { x: 100, y: 300 });
    const ink = inkBox(d, 1);
    // inkBox는 보이는 쪽(시계 방향 90° 돌린 600×400, 왼쪽 위 원점) 픽셀 — 쪽 좌표 (100, 300)은 보이는 (300, 100)
    assert.ok(center(ink).every((v, k) => Math.abs(v - [300, 100][k]) < 1.5), `회전 쪽 체크 가운데 ${JSON.stringify(ink)}`);
    assert.throws(() => d.toggleCheck(0, { x: 'a', y: 0 }), /체크 위치/);
    const d2 = await open(d.save()); d.close();
    assert.deepStrictEqual(d2.objects(0).filter((o) => o.type === 'text').map((o) => o.text).sort(), ['✓', '✔']);
    assert.strictEqual(d2.objects(1)[r.idx].text, '✔');
    d2.close();
    console.log('체크 표시 OK');
  }

  // --- 투명 PNG(도장): 알파가 남아 밑 글자·색이 비친다 ---
  {
    const d = await open(buildPdf({ pages: [{ content: '1 0 0 rg 0 0 400 400 re f' }] })); // 빨간 바탕
    const w = 8, h = 8, data = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(x < 4 ? [0, 255, 0, 0] : [0, 0, 255, 255], (y * w + x) * 4); // 왼쪽 투명, 오른쪽 파랑
    const r = d.insertImage(0, { kind: 'rgba', data, width: w, height: h }, { x: 0, y: 0, w: 400, h: 400 });
    assert.ok(r.ok);
    const d2 = await open(d.save()); d.close();
    const raw = d2._renderRaw(0, 1), px = (x, y) => [...raw.data.subarray(y * raw.stride + x * 4, y * raw.stride + x * 4 + 3)];
    assert.deepStrictEqual(px(100, 200), [255, 0, 0], '투명한 칸은 밑의 빨강이 보인다');
    assert.deepStrictEqual(px(300, 200), [0, 0, 255], '불투명 칸은 이미지 색');
    assert.strictEqual(d2.imageStats(0)[0].hasAlpha, true);
    assert.ok(d2.resizeObject(0, r.idx, { x: 10, y: 10, w: 100, h: 100 }).ok, '크기 조절도 된다');
    d2.close();
    console.log('투명 이미지 OK');
  }

  // --- PDF 암호 걸기(pdf-encrypt.js, AES-256 R6): 암호 없이 거절 · 여는/권한 암호로 열면 쪽 수·글자·픽셀 그대로 · 권한 비트 ---
  {
    const crypto = require('crypto');
    const { encryptPdf, parsePdf, permissionBits, normalizePassword, passwordProblem } = require('./pdf-encrypt');
    const F = require('./pdf-test-fixtures');
    const texts = (d) => Array.from({ length: d.pageCount }, (_, i) => d.pageText(i));
    const pixels = (d) => Array.from({ length: d.pageCount }, (_, i) => crypto.createHash('sha256').update(d._renderRaw(i, 1).data).digest('hex'));
    const look = (d) => ({ pages: d.pageCount, texts: texts(d), pixels: pixels(d), title: d.metaText('Title') });
    // plain을 암호화해 원본과 같은지 본다. 돌려주는 값은 암호화한 바이트
    const roundTrip = async (label, plain, opts) => {
      const ref = await open(plain), want = look(ref); ref.close();
      const out = encryptPdf(plain, opts);
      await assert.rejects(open(out), (e) => e.code === 'PASSWORD_REQUIRED', `${label}: 암호 없이는 열리지 않는다`);
      await assert.rejects(open(out, 'wrong-password'), (e) => e.code === 'PASSWORD_WRONG', `${label}: 틀린 암호`);
      for (const pw of [opts.userPassword, opts.ownerPassword].filter(Boolean)) {
        const d = await open(out, pw);
        assert.strictEqual(d.securityRevision, 6, `${label}: AES-256(R6)`);
        assert.deepStrictEqual(look(d), want, `${label}: ${pw === opts.userPassword ? '여는' : '권한'} 암호로 열면 쪽 수·글자·픽셀·제목 그대로`);
        d.close();
      }
      return out;
    };

    // 1) 여러 쪽 글자 문서 — 평문 글자가 파일에 남지 않는다
    const multi = F.buildPdf({ pages: [{}, { w: 600, h: 300 }, { content: 'BT /F1 30 Tf 50 200 Td (Third page) Tj ET' }] });
    let out = await roundTrip('여러 쪽', multi, { userPassword: 'pw', ownerPassword: 'owner-pw' });
    assert.ok(!out.includes('Third page') && !out.includes('Page 2'), '콘텐츠 스트림이 암호화된다');
    assert.ok(out.includes('/V 5 /R 6') && out.includes('/AESV3') && out.includes('/EncryptMetadata true'));

    // 2) 엔진으로 편집한 문서(투명 PNG 이미지 + 한글 글상자 = 내장 글꼴) — 실제 저장 경로(entry.doc.save())의 바이트
    {
      const d = await open(F.buildPdf({ pages: [{}, {}] }));
      const { decodePng } = require('./image-util');
      const px = decodePng(F.makePng(16, 16, (x, y) => [x * 16, y * 16, 128, x < 8 ? 255 : 90]));
      assert.ok(d.insertImage(0, { kind: 'rgba', data: px.data, width: px.width, height: px.height }, { x: 100, y: 100, w: 120, h: 120 }).ok);
      assert.ok(d.addTextBox(1, { x: 40, y: 300, text: '암호 걸기 시험\n둘째 줄', size: 18 }).ok);
      const saved = d.save(); d.close();
      assert.ok(saved.includes('/FontFile'), '글꼴이 내장돼 있다');
      await roundTrip('이미지·글꼴', saved, { userPassword: 'pw' });
    }

    // 3) 객체 스트림 + xref 스트림. PDFium 저장은 객체 스트림을 펼쳐 고전 xref로 쓰지만 옛 xref 스트림 객체(/Type/XRef)를
    //    보통 객체로 남긴다(실측 2026-10-14) → 원본·저장본 둘 다 암호화해 보고, 남은 xref 스트림 객체는 버린다
    {
      const src = F.buildObjStmPdf({ pages: [{}, { text: 'Second (objstm)', w: 500 }] });
      const d = await open(src), saved = d.save(); d.close();
      assert.ok(!saved.includes('/Type/ObjStm') && saved.includes('/Type/XRef') && saved.includes('\nxref'), 'PDFium 저장본: 객체 스트림은 펼치고 xref 스트림 객체는 남긴다');
      for (const b of [src, saved]) {
        out = await roundTrip('객체 스트림', b, { userPassword: 'pw', ownerPassword: 'o' });
        assert.ok(!out.includes('/ObjStm') && !out.includes('/XRef'), '객체 스트림·xref 스트림은 펼쳐서 버린다');
      }
    }

    // 4) 증분 저장: 나중 구간의 객체가 이긴다
    {
      const base = F.buildPdf({ pages: [{}] }); // 1 카탈로그 · 2 쪽 트리 · 3 글꼴 · 4 콘텐츠 · 5 쪽
      const upd = F.appendUpdate(base, { objs: [{ n: 4, stream: 'BT /F1 24 Tf 40 40 Td (Updated) Tj ET' }], root: 1, size: 6 });
      assert.strictEqual(parsePdf(upd).get(4).data.toString('latin1'), 'BT /F1 24 Tf 40 40 Td (Updated) Tj ET');
      out = await roundTrip('증분 저장', upd, { userPassword: 'pw' });
      const d = await open(out, 'pw'); assert.strictEqual(d.pageText(0), 'Updated'); d.close();
    }

    // 5) 까다로운 문법: 주석 · 이름 #xx · 문자열 이스케이프 · 16진 문자열 · 간접 /Length · 틀린 /Length · 이진 이미지 데이터
    {
      out = await roundTrip('까다로운 문법', F.buildTrickyPdf(), { userPassword: 'pw' });
      const d = await open(out, 'pw');
      assert.deepStrictEqual([d.metaText('Title'), d.metaText('Author'), d.metaText('Subject')], ['Café (nested (ok)) \\ backslashA', 'Hi', 'line1\r\nline2'], '문서 정보 문자열이 그대로 풀린다');
      assert.strictEqual(d.pageText(0), 'Tricky (text)\r\nSecond');
      d.close();
      assert.ok(!out.includes('nested'), '문서 정보 문자열도 암호화된다');
    }

    // 6) 동봉 샘플(읽기만)
    await roundTrip('동봉 샘플', fs.readFileSync(path.join(WS, '독서모임_안내.pdf')), { userPassword: 'sample-pw', ownerPassword: 'sample-owner' });

    // 7) 한글 암호 + 권한 제한(인쇄·복사 금지, 수정 허용). 권한 암호를 주지 않으면 임의 값이라 여는 암호로는 제한된 채로 열린다
    {
      out = await roundTrip('한글 암호', multi, { userPassword: '비밀번호123', allow: { print: false, copy: false } });
      const d = await open(out, '비밀번호123'), p = d.permissions;
      assert.deepStrictEqual([p & 4, p & 2048, p & 16, p & 8, p & 32], [0, 0, 0, 8, 32], '인쇄·고품질 인쇄·복사 꺼짐, 수정·주석 켜짐');
      assert.deepStrictEqual(d.security, { encrypted: true, openPassword: true, restricted: true });
      d.close();
      const o = await open(encryptPdf(multi, { userPassword: 'u', ownerPassword: 'own', allow: { print: false, copy: false, modify: false } }), 'own');
      assert.strictEqual(o.security.restricted, false, '권한 암호로 열면 제한이 없다');
      o.close();
      const u = await open(encryptPdf(multi, { userPassword: 'u', allow: { modify: false } }), 'u');
      assert.deepStrictEqual([u.permissions & 8, u.permissions & 32, u.permissions & 4, u.permissions & 16], [0, 0, 4, 16]);
      u.close();
    }

    // 8) 암호 규칙 · 거절
    assert.strictEqual(permissionBits(), -4, '모두 허용 = -4');
    assert.strictEqual(permissionBits({ print: false, copy: false, modify: false }) >>> 0, 0xfffff2c0);
    assert.strictEqual(normalizePassword('ＡＢＣ１­'), 'ABC1', 'NFKC + 없앨 글자');
    assert.strictEqual(normalizePassword('비밀번호123'), '비밀번호123', '한글은 그대로');
    (await open(encryptPdf(multi, { userPassword: 'ＡＢＣ' }), 'ABC')).close(); // 정규화한 UTF-8로 암호를 만든다
    assert.strictEqual(passwordProblem(''), '암호를 입력하세요.');
    assert.strictEqual(passwordProblem('가'.repeat(42)), null, '한글 42자 = 126바이트');
    assert.match(passwordProblem('가'.repeat(43)), /127바이트/);
    assert.match(passwordProblem('a'.repeat(128)), /127바이트/);
    assert.throws(() => encryptPdf(multi, { userPassword: '' }), (e) => e.code === 'BAD_PASSWORD');
    assert.throws(() => encryptPdf(F.buildPdf({ encrypt: { user: 'x', owner: 'y' } }), { userPassword: 'pw' }), (e) => e.code === 'ALREADY_ENCRYPTED', '이미 암호화된 입력은 거절');
    assert.throws(() => encryptPdf(Buffer.from('not a pdf'), { userPassword: 'pw' }), /PDF 파일이 아닙니다/);
    const a = encryptPdf(multi, { userPassword: 'same' }), b = encryptPdf(multi, { userPassword: 'same' });
    const field = (buf, k) => new RegExp(`/${k} <([0-9a-f]+)>`).exec(buf.latin1Slice(0, buf.length))[1];
    assert.notStrictEqual(field(a, 'O'), field(b, 'O'), '권한 암호가 없으면 매번 임의 값(여는 암호에서 끌어내지 않는다)');
    assert.notStrictEqual(field(a, 'U'), field(b, 'U'), '솔트가 매번 다르다');
    console.log('PDF 암호 걸기 OK');
  }

  // 2단계 조각별 편집의 엔진 도구: 글자 폭 추정(measureText)·본뜬 새 객체(cloneText)·객체 가르기(splitText)·점 중심 축소(scaleAbout)
  {
    const { buildGroupingRawPdfs } = require('./pdf-test-fixtures');
    const d = await open(buildGroupingRawPdfs()['15-tj-kerning']);
    const objs = d.objects(0), total = objs.find((o) => o.text === 'Total amount due today'), lf = objs.find((o) => o.text === 'Left field Right field');
    // 글리프 폭 추정 = 그 낱말의 실제 진행 폭(TJ 낱말 틈 −278은 낱말 사이라 빠진다)
    const m = d.measureText(0, total.idx, 'amount'), a0 = total.text.indexOf('amount'), a1 = a0 + 5;
    const real = total.glyphs[a1][0] + total.glyphs[a1][2] - total.glyphs[a0][0];
    assert.ok(m.ok && !m.fallback && Math.abs(m.adv.reduce((p, q) => p + q, 0) - real) < 0.2, `measureText ${m.adv.reduce((p, q) => p + q, 0)} vs ${real}`);
    // 본뜬 새 객체: 맨 뒤에, 같은 글꼴·크기·행렬
    const c = d.cloneText(0, total.idx, 'Copy');
    const after = d.objects(0), copy = after[c.idx];
    assert.ok(c.ok && c.idx === objs.length && copy.text === 'Copy' && copy.font === total.font && copy.size === total.size && copy.origin.x === total.origin.x, JSON.stringify(c));
    assert.strictEqual(after[total.idx].text, total.text, '원래 객체는 그대로');
    // 가르기: 15d를 'R' 앞에서 — 앞은 제자리, 뒤는 그 글자 자리의 새 객체
    const k = lf.text.indexOf('Right'), s = d.splitText(0, lf.idx, [k]);
    const o2 = d.objects(0);
    assert.ok(s.ok && s.idxs.length === 2 && s.idxs[0] === lf.idx, JSON.stringify(s));
    assert.strictEqual(o2[lf.idx].text.trim(), 'Left field');
    assert.ok(o2[s.idxs[1]].text === 'Right field' && Math.abs(o2[s.idxs[1]].glyphs[0][0] - lf.glyphs[k][0]) < 0.01, '뒤 조각은 그 글자 자리에서');
    // 점 중심 축소: 시작점(기준선) 고정, 크기 절반
    const b0 = o2[s.idxs[1]];
    assert.ok(d.scaleAbout(0, [s.idxs[1]], 0.5, b0.origin.x, b0.origin.y).ok);
    const b1 = d.objects(0)[s.idxs[1]];
    assert.ok(Math.abs(b1.origin.x - b0.origin.x) < 0.01 && Math.abs(b1.scaledSize - b0.scaledSize / 2) < 0.01, '시작점 고정, 크기 절반');
    d.close();
    console.log('2단계 엔진 도구 OK');
  }

  // 한글 경로로 실행된 앱: 패키징 exe는 argv[1]이 연 파일 경로다. `node -e 코드 <경로>`도 argv[1]이 그 경로라 같은 조건이 된다.
  // thisProgram을 고정하지 않으면 PDFium 초기화가 "Aborted(Assertion failed)"로 죽는다
  {
    const { spawnSync } = require('child_process');
    const code = `require(${JSON.stringify(path.join(__dirname, 'pdf-engine.js'))}).open(require('fs').readFileSync(${JSON.stringify(path.join(WS, '독서모임_안내.pdf'))}))`
      + `.then((d) => { console.log('pages=' + d.pageCount); d.close(); }, (e) => { console.log('FAIL ' + e.message); process.exit(1); })`;
    const r = spawnSync(process.execPath, ['-e', code, 'C:\\문서\\계약서 사본.pdf'], { encoding: 'utf8' });
    assert.ok(r.status === 0 && /pages=\d+/.test(r.stdout), `한글 argv[1]로 PDFium 초기화 실패: ${r.stdout}${r.stderr}`);
    console.log('한글 경로 실행 인자 OK');
  }

  console.log('\nOK — 모든 검사 통과');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
