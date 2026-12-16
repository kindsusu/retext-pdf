// 자체 검사: node app/pdf-ocr.test.js
// v6 Wave E2 글자 인식(OCR)을 설정·네트워크 차단 → 합성 스캔(글을 그려 그림 PDF로 만든 쪽) 인식 → 보이지 않는 글자 층(자리·찾기·개인정보·Markdown·가리기)
// → 편집 가능한 글자 → 진짜 PDFium 라우트(127.0.0.1:4971 — 진행·취소·영역 인식·일괄 처리) → 기울기 → 패키징 설정 순으로 검사한다.
// 시험 PDF는 여기서 만든다(빈 A4에 글상자로 한글·영문을 쓰고 기존 그림 PDF 경로로 그림만 남긴다). 홈 폴더·앱 데이터는 저장소 tmp\ 아래 임시 폴더로 돌린다.
// 사용자 앱의 4747 포트는 쓰지 않는다. 큰 말뭉치·방향(180°) 검사는 따로: npm run test:ocr (tools/ocr-corpus.js)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const TMP_ROOT = path.join(__dirname, '..', 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const DIR = fs.mkdtempSync(path.join(TMP_ROOT, 'ocr-'));
const HOME = path.join(DIR, 'home'); fs.mkdirSync(HOME);
process.env.HOME = HOME; process.env.USERPROFILE = HOME;
process.env.RETEXTPDF_DATA = path.join(DIR, 'data');
process.env.RETEXTPDF_NO_LISTEN = '1';
const PORT = 4971;
process.env.RETEXTPDF_PORT = String(PORT);

const OCR = require('./pdf-ocr');
const { open } = require('./pdf-engine');
const { buildPdf, buildRawPdf } = require('./pdf-test-fixtures');
const UM = require('./ui-model');
const pii = require('./pii');
const MD = require('./pdf-markdown');
const { redactArea, maskParts } = require('./pdf-edit-service');
const T0 = Date.now();
const lap = (label) => console.log(`  ${label} (${((Date.now() - T0) / 1000).toFixed(1)}초)`);

// 비슷함: 1 − 편집 거리 / 긴 쪽 길이(공백은 빼고 비교 — 띄어쓰기는 OCR이 흔히 틀린다)
function similarity(a, b) {
  a = [...String(a).replace(/\s+/g, '')]; b = [...String(b).replace(/\s+/g, '')];
  if (!a.length && !b.length) return 1;
  let prev = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}
const iou = (a, b) => {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)), iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy, area = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
  return inter / (area(a) + area(b) - inter);
};
// electron-builder files 패턴(여기서 쓰는 것만: * · ** · {a,b}) → 정규식
const globRe = (g) => new RegExp('^' + g.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\{([^}]+)\}/g, (_, x) => `(${x.split(',').join('|')})`)
  .replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
const union = (rects) => ({ x0: Math.min(...rects.map((r) => r.x0)), y0: Math.min(...rects.map((r) => r.y0)), x1: Math.max(...rects.map((r) => r.x1)), y1: Math.max(...rects.map((r) => r.y1)) });

// 합성 스캔: 빈 A4에 글을 쓰고(맑은 고딕) 200dpi로 그린 픽셀을 deg만큼 돌려(흰 바탕) 그림 하나만 든 쪽으로. truth = 원래 글자 자리(돌리기 전)
const LINES = [['독서 모임 안내문 OCR Test', 22], ['개인정보 보호법에 따라 처리합니다.', 16], ['The quick brown fox jumps over the lazy dog.', 16], ['연락처: 010-1234-5678', 16], ['회의 자료는 다음 주 월요일까지 보내 주세요.', 16]];
const WORDS = ['독서', '개인정보', 'quick', '010-1234-5678', '월요일까지'];
async function syntheticScan({ deg = 0, dpi = 200 } = {}) {
  const src = await open(buildPdf({ pages: [{ w: 595, h: 842, content: '' }] }));
  LINES.forEach(([t, size], k) => src.addTextBox(0, { text: t, x: 60, y: 770 - k * 48, size }));
  const truth = {};
  for (const w of WORDS) truth[w] = union(src.find(0, w)[0].rects);
  const raw = src._renderRaw(0, dpi / 72);
  src.close();
  const W = raw.w, H = raw.h, data = Buffer.alloc(W * H * 4, 255), th = deg * Math.PI / 180, cx = W / 2, cy = H / 2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dx = x - cx, dy = y - cy;
    const sx = Math.round(cx + dx * Math.cos(th) - dy * Math.sin(th)), sy = Math.round(cy + dx * Math.sin(th) + dy * Math.cos(th));
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    raw.data.copy(data, (y * W + x) * 4, sy * raw.stride + sx * 4, sy * raw.stride + sx * 4 + 4);
  }
  const d = await open(buildPdf({ pages: [{ w: 595, h: 842, content: '' }] }));
  d.insertImage(0, { kind: 'rgba', data, width: W, height: H, quality: 90 }, { x: 0, y: 0, w: 595, h: 842 });
  const bytes = d.save(); d.close();
  return { bytes, truth };
}
// 쪽 하나 인식해 엔진 모양 줄로(서버 ocrPage와 같은 길)
async function ocrDocPage(doc, i, opts = {}) {
  const s = 300 / 72, bmp = doc._renderRaw(i, s);
  const r = await OCR.recognize(bmp, { langs: ['kor', 'eng'], ...opts });
  return { r, lines: OCR.toPageLines(r.lines, (pts) => doc.pixelToPage(i, s, pts)) };
}
const inkIn = (raw, scale, r) => { // 쪽 좌표 사각형 안의 진한 픽셀 수
  let n = 0;
  for (let y = Math.floor((raw.h / scale - r.y1) * scale); y < Math.ceil((raw.h / scale - r.y0) * scale); y++) {
    for (let x = Math.floor(r.x0 * scale); x < Math.ceil(r.x1 * scale); x++) {
      const p = y * raw.stride + x * 4;
      if (raw.data[p] + raw.data[p + 1] + raw.data[p + 2] < 300) n++;
    }
  }
  return n;
};

(async () => {
  // ── 1. 설정: 모든 경로가 앱 안 파일 · 데이터 해시 · 네트워크 차단 ──────────────────────────
  {
    const o = OCR.workerOptions();
    for (const k of ['workerPath', 'langPath']) {
      assert.ok(path.isAbsolute(o[k]) && fs.existsSync(o[k]), `${k}는 앱 안의 실제 파일·폴더: ${o[k]}`);
      assert.ok(!/^[a-z][a-z0-9+.-]*:\/\//i.test(o[k]), `${k}가 주소가 아니다`);
    }
    assert.strictEqual(o.workerPath, path.join(__dirname, 'ocr-worker.js'));
    assert.strictEqual(o.langPath, path.join(__dirname, 'vendor', 'ocr'));
    assert.strictEqual(o.cacheMethod, 'none', '인식 데이터를 캐시 폴더에 쓰거나 읽지 않는다');
    assert.strictEqual(o.gzip, false);
    assert.ok(!('corePath' in o), 'WASM 엔진은 node_modules의 tesseract.js-core를 require한다(주소 없음)');
    const st = OCR.status();
    assert.strictEqual(st.available, true, JSON.stringify(st));
    assert.deepStrictEqual(st.langs.map((l) => [l.code, l.ok]), [['kor', true], ['eng', true]]);
    assert.deepStrictEqual(OCR.normLangs(['eng', 'kor']), ['kor', 'eng'], '한국어를 앞에');
    assert.throws(() => OCR.normLangs(['jpn']), /지원하지 않는 인식 언어/);
    assert.throws(() => OCR.normLangs([]), /언어를 하나 이상/);
    assert.strictEqual(OCR._test.unpacked('C:\\x\\resources\\app.asar\\app\\vendor\\ocr'), 'C:\\x\\resources\\app.asar.unpacked\\app\\vendor\\ocr', '설치본은 asar 밖 경로');
    // 작업 스레드는 네트워크 길이 막혀 있다: 일부러 주소를 줘도 받지 못하고 우리 차단 메시지로 실패한다(DNS 오류가 아니라)
    const { createWorker, OEM } = OCR._test.tesseract();
    let thread = null;
    const err = await new Promise((resolve) => {
      const t = setTimeout(() => resolve('시간 초과'), 20000);
      createWorker(['kor'], OEM.LSTM_ONLY, { ...o, langPath: 'https://example.invalid/tessdata', errorHandler: (m) => { clearTimeout(t); resolve(String(m)); } }).catch(() => {});
      thread = OCR._test.lastThread(); // 언어를 못 받은 createWorker는 끝나지 않는다 → 스레드를 직접 끝낸다(남기면 시험 프로세스가 안 끝난다)
    });
    await thread?.terminate();
    assert.match(err, /네트워크를 쓰지 않습니다 \(fetch 차단/, `작업 스레드의 네트워크 차단: ${err}`);
    for (const w of ['http.request', 'net.connect', 'dns.lookup', 'tls.connect']) assert.ok(fs.readFileSync(o.workerPath, 'utf8').includes(w.split('.')[0]), `ocr-worker.js가 ${w}를 막는다`);
    // 순수 함수: 낱말 잇기(음절마다 따로 온 한글 낱말을 줄 글의 띄어쓰기대로)
    const bb = (x0, x1) => ({ x0, y0: 0, x1, y1: 10 });
    const jw = OCR._test.joinWords([{ text: '개', conf: 90, bbox: bb(0, 10) }, { text: '인', conf: 80, bbox: bb(10, 20) }, { text: '정보', conf: 95, bbox: bb(20, 40) }, { text: '보호법', conf: 90, bbox: bb(50, 80) }], '개인정보 보호법\n');
    assert.deepStrictEqual(jw.map((w) => [w.text, w.bbox.x0, w.bbox.x1]), [['개인정보', 0, 40], ['보호법', 50, 80]]);
    const { segment } = require('./ocr-layout');
    const table = { w: 630, h: 280, g: Buffer.alloc(630 * 280, 255) };
    const draw = (x, y, w, h) => {
      for (let j = y; j < y + h; j++) table.g.fill(0, j * table.w + x, j * table.w + x + w);
    };
    for (const y of [40, 100, 235]) draw(10, y, 600, 3);
    for (const x of [10, 310, 607]) draw(x, 40, 3, 198);
    for (const y of [13, 53, 118, 155]) for (const x of [250, 330]) draw(x, y, 44, 25);
    const copy = Buffer.from(table.g);
    const result = segment(table);
    assert.deepStrictEqual(result.boxes.map((b) => [b.x0, b.y0]), [13, 53, 118, 155].flatMap((y) => [[250, y], [330, y]]));
    assert.ok(copy.equals(table.g), '선 제거는 인식 복사본에만 적용한다');
    const basic = [{ w: 100, words: [{ text: '웰할인', t0: 0, t1: 46 }, { text: '안내', t0: 57, t1: 100 }] }];
    const correction = UM.correctedOcrLines(basic, '웹할인 안내');
    assert.deepStrictEqual(correction[0].words[0], { text: '웹할인', t0: 0, t1: 46 });
    assert.strictEqual(UM.correctedOcrLines(basic, '웹할인안내')[0].words[0].t1, 100);
    assert.throws(() => UM.correctedOcrLines(basic, '웹할인\n안내'), /줄 수/);
    // 돌리기·되돌리기는 서로 역
    const g = { g: Buffer.from([1, 2, 3, 4, 5, 6]), w: 3, h: 2 };
    for (const k of [1, 2, 3]) { const r = OCR._test.rotGray(g, k); const [x, y] = OCR._test.unrot(k, ...(k === 1 ? [1.5, 0.5] : k === 2 ? [2.5, 1.5] : [0.5, 2.5]), 3, 2); assert.ok(Number.isFinite(x) && Number.isFinite(y) && r.g.length === 6); }
    lap('설정·데이터 해시·네트워크 차단 검사 통과');
  }

  // ── 2. 합성 스캔 → 스캔한 쪽 알아보기 → 인식(한국어+영어) → 보이지 않는 글자 층 ─────────────────
  const scan = await syntheticScan();
  const scanFile = path.join(DIR, '스캔.pdf'); fs.writeFileSync(scanFile, scan.bytes);
  // Nested forms transform the image twice. The top-level form stays a single object.
  {
    const stream = (props, data) => ({ dict: `<< ${props} /Length ${data.length} >>`, data: Buffer.from(data) });
    const d = await open(buildRawPdf([
      '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /XObject << /F 5 0 R >> >> /Contents 4 0 R >>',
      stream('', 'q 2 0 0 2 20 10 cm /F Do Q'),
      stream('/Type /XObject /Subtype /Form /BBox [0 0 190 190] /Resources << /XObject << /G 6 0 R >> >>', 'q 1 0 0 1 10 5 cm /G Do Q'),
      stream('/Type /XObject /Subtype /Form /BBox [0 0 180 180] /Resources << /XObject << /I 7 0 R >> >>', 'q 160 0 0 160 0 0 cm /I Do Q'),
      stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray', 'A'),
    ]));
    const objects = d.objects(0);
    assert.strictEqual(objects.length, 1);
    assert.deepStrictEqual(UM.scanImages(objects), [{ x0: 40, y0: 20, x1: 360, y1: 340 }]);
    assert.strictEqual(UM.scanPageInfo(objects, d.pageSize(0)).kind, 'image');
    d.close();
  }
  {
    const d = await open(scan.bytes), bmp = d._renderRaw(0, 2);
    for (let i = 0; i < bmp.data.length; i++) bmp.data[i] = 165 + Math.round(bmp.data[i] * 90 / 255);
    const pale = await OCR.recognize(bmp, { orientation: 0 });
    assert.strictEqual(pale.recovery, 'contrast');
    assert.ok(pale.text.includes('quick'));
    bmp.data.fill(255);
    assert.strictEqual((await OCR.recognize(bmp)).lines.length, 0);
    d.close();
  }
  let searchBytes;
  {
    const d = await open(scan.bytes);
    assert.strictEqual(d.pageText(0).trim(), '', '그림 PDF에는 글자가 없다');
    const info = UM.scanPageInfo(d.objects(0), d.pageSize(0));
    assert.deepStrictEqual([info.scanned, info.chars], [true, 0], `스캔한 쪽으로 알아본다 ${JSON.stringify(info)}`);
    assert.ok(info.imageCover > 0.95);
    const rss0 = process.memoryUsage().rss;
    const { r, lines } = await ocrDocPage(d, 0);
    const rss1 = process.memoryUsage().rss;
    console.log(`  인식 ${r.ms}ms · 신뢰도 ${r.confidence}% · 메모리 +${((rss1 - rss0) / 1048576).toFixed(0)}MB (프로세스 ${(rss1 / 1048576).toFixed(0)}MB)`);
    const got = r.lines.map((l) => l.text);
    LINES.forEach(([t], k) => {
      const best = Math.max(...got.map((g2) => similarity(g2, t)));
      assert.ok(best >= 0.85, `${k + 1}번째 줄 "${t}" 인식 비슷함 ${best.toFixed(2)} ≥ 0.85 — 읽은 글: ${JSON.stringify(got)}`);
    });
    assert.ok(r.confidence >= 75, `평균 신뢰도 ${r.confidence}`);
    assert.strictEqual(r.angle, 0); assert.strictEqual(r.orientation, 0);
    const a = d.addOcrLayers([{ i: 0, lines }], { mode: 'search' });
    assert.ok(a.ok && a.words >= 20 && a.dropped === 0, JSON.stringify(a));
    searchBytes = d.save(); d.close();
    const e = await open(searchBytes);
    const objs = e.objects(0);
    const ocrObjs = objs.filter((o) => o.ocr === 'search');
    assert.strictEqual(ocrObjs.length, a.words, '낱말마다 글자 객체 하나');
    assert.ok(ocrObjs.every((o) => o.hidden && o.renderMode === 3), '보이지 않는 글자(렌더 모드 3)');
    assert.strictEqual(objs.filter((o) => o.type === 'image').length, 1, '그림은 그대로');
    assert.ok(!UM.scanPageInfo(objs, e.pageSize(0)).scanned, '인식한 쪽은 더 이상 스캔한 쪽이 아니다');
    // 찾기: 낱말이 찾히고, 찾은 자리가 원래 글자 자리와 겹친다(IoU — 그림 속 글자 위에 정확히 겹쳐 있다)
    for (const w of WORDS) {
      const hits = e.find(0, w);
      assert.ok(hits.length >= 1, `찾기 "${w}"`);
      const box = union(hits[0].rects), v = iou(box, scan.truth[w]);
      assert.ok(v >= 0.5, `"${w}" 찾은 자리와 원래 글자 자리 IoU ${v.toFixed(2)} ≥ 0.5 (${JSON.stringify(box)} vs ${JSON.stringify(scan.truth[w])})`);
    }
    assert.ok(e.find(0, '모임 안내문').length >= 1, '띄어쓰기가 든 말도 찾는다(낱말 뒤 띄어쓰기를 넣었다)');
    // 낱말 상자(tesseract)와 넣은 글자 객체 상자: 같은 낱말끼리 IoU
    const wordObjs = ocrObjs.filter((o) => /^(개인정보|quick|월요일까지)$/.test(o.text.trim()));
    assert.ok(wordObjs.length >= 2);
    for (const o of wordObjs) {
      const t = scan.truth[o.text.trim()], v = iou(o.bounds, t);
      assert.ok(v >= 0.5, `글자 객체 "${o.text}" 상자와 원래 자리 IoU ${v.toFixed(2)}`);
    }
    // 개인정보 찾기 · Markdown 내보내기 · 글자 추출(복사)이 OCR 글자를 읽는다
    const { text } = e.pageChars(0);
    assert.ok(pii.findPii(text, { kinds: ['phone'] }).some((h) => /010-?1234-?5678/.test(h.text || text.slice(h.start, h.end))), '개인정보 찾기(전화번호)');
    const md = MD.convert([{ ...e.pageSize(0), objs }], { format: 'md' }).text;
    assert.ok(md.includes('독서') && md.includes('quick'), `Markdown에 OCR 글자: ${md.slice(0, 120)}`);
    assert.ok(similarity(e.pageText(0), LINES.map((l) => l[0]).join('')) >= 0.85, '글자 추출(복사·다른 뷰어) 전체 비슷함');
    // 진짜 가리기: OCR 글자를 덮은 영역을 가리면 그 낱말이 파일에서 사라진다(그림 픽셀도 칠한다)
    const t = scan.truth['개인정보'], box = { x0: t.x0 - 2, y0: t.y0 - 2, x1: t.x1 + 2, y1: t.y1 + 2 };
    const before = e._renderRaw(0, 1);
    // 보이지 않는 낱말의 줄 높이는 그 낱말 글자 크기로만 잰다(같은 줄 다른 낱말 상자로 넓히지 않는다)
    const hw = e.objects(0).find((o) => o.ocr === 'search' && o.text.trim() === '개인정보'), band = e.lineBand(0, hw);
    assert.ok(band && Math.abs(band.y0 - (band.y - 0.25 * band.em)) < 1e-6 && Math.abs(band.y1 - (band.y + 0.85 * band.em)) < 1e-6, `투명 글자 줄 높이: ${JSON.stringify(band)}`);
    const rr = redactArea(e, 0, box, { color: [0, 0, 0, 255] });
    assert.ok(rr.images.painted >= 1, '그림 픽셀도 칠한다');
    // 덮개는 끌어 감싼 영역 안에만 — OCR 낱말 줄 덮개가 영역 밖(표 칸 테두리)까지 지우지 않는다(2026-12-07 사용자 보고)
    const out = e.objects(0).filter((o) => o.mask && (o.bounds.x0 < box.x0 - 0.01 || o.bounds.y0 < box.y0 - 0.01 || o.bounds.x1 > box.x1 + 0.01 || o.bounds.y1 > box.y1 + 0.01));
    assert.deepStrictEqual(out.map((o) => o.bounds), [], `영역(${JSON.stringify(box)}) 밖으로 나간 덮개`);
    const red = await open(e.save());
    assert.strictEqual(red.find(0, '개인정보').length, 0, '가린 OCR 낱말은 찾히지 않는다');
    assert.ok(!red.pageChars(0).text.includes('개인정보'), '글자 추출에도 없다');
    assert.ok(red.find(0, 'quick').length >= 1, '가리지 않은 낱말은 남는다');
    assert.ok(inkIn(red._renderRaw(0, 1), 1, box) > inkIn(before, 1, box), '가린 자리는 검게 덮였다');
    red.close(); e.close();
    lap('합성 스캔 인식·보이지 않는 글자 층(찾기·IoU·개인정보·Markdown·가리기) 검사 통과');
  }

  // ── 3. 편집 가능한 글자: 그림의 글자 자리를 배경색으로 지우고 보이는 글자 줄로 ─────────────────
  {
    const d = await open(scan.bytes);
    const { lines } = await ocrDocPage(d, 0);
    const before = d._renderRaw(0, 1);
    const a = d.addOcrLayers([{ i: 0, lines }], { mode: 'edit' });
    assert.ok(a.ok && a.painted === 1 && a.covers === 0, JSON.stringify(a));
    const objs = d.objects(0), vis = objs.filter((o) => o.ocr === 'edit');
    assert.strictEqual(vis.length, a.lines, '줄마다 보이는 글자 객체 하나(기존 줄 편집기로 고친다)');
    assert.ok(vis.every((o) => !o.hidden && o.renderMode === 0));
    const line2 = vis.find((o) => similarity(o.text, LINES[1][0]) >= 0.85);
    assert.ok(line2, `둘째 줄 글자 객체: ${vis.map((o) => o.text).join(' | ')}`);
    assert.ok(Math.abs(line2.scaledSize - 16) <= 3, `글자 크기가 원래(16pt)와 비슷하다: ${line2.scaledSize}`);
    assert.ok(Math.abs(line2.color[0] - 0) <= 90, `글자 색은 진하다: ${line2.color}`);
    const after = d._renderRaw(0, 1), t = scan.truth['개인정보'];
    assert.ok(inkIn(after, 1, t) > 20 && inkIn(before, 1, t) > 20, '그 자리에 다시 쓴 글자가 보인다');
    const bytes = d.save(); d.close();
    const e = await open(bytes);
    assert.ok(e.find(0, '개인정보').length >= 1 && e.find(0, 'quick').length >= 1);
    // 다시 인식(편집 → 검색용): 전에 넣은 OCR 글자는 교체된다(겹쳐 두 번 찾히지 않는다)
    const again = e.addOcrLayers([{ i: 0, lines }], { mode: 'search' });
    assert.strictEqual(again.removed, a.lines, '옛 OCR 글자를 뺐다');
    assert.strictEqual(e.find(0, 'quick').length, 1);
    e.close();
    lap('편집 가능한 글자(배경 칠하기·크기·색·다시 인식 교체) 검사 통과');
  }

  // ── 3b. 검색용 글자를 고치거나 가려도 쪽 전체 스캔 그림은 그대로다 ─────────────────
  // 2026-11-09 사용자 보고: 회전한 스캔 쪽(가로 그림 + /Rotate 270)에서 OCR한 제목 줄을 가리자 쪽 전체가 하얘지고 검은 덮개만 남았다.
  // 투명 글자를 드러내는 덮개가 쪽 전체 그림을 "타일"로 여겨 그림 전체로 커졌고, 회전한 쪽에서는 줄 방향이 아닌 축으로 좁혔다
  {
    const covers = (d) => d.objects(0).filter((o) => o.mask);
    const whiteShare = (raw) => { let n = 0; for (let k = 0; k < raw.data.length; k += 4) if (raw.data[k] + raw.data[k + 1] + raw.data[k + 2] > 735) n++; return n / (raw.data.length / 4); };
    // (가) 보통 스캔의 검색용 낱말 고치기(투명 글자 드러내기): 덮개는 그 낱말 자리만 — 쪽 끝까지 이어진 띠가 아니다
    {
      const d = await open(searchBytes);
      const w = d.objects(0).find((o) => o.ocr === 'search' && o.text.trim() === '개인정보');
      assert.ok(w, '검색용 낱말 "개인정보"');
      const r = d.setText(0, w.idx, '개인정보');
      assert.ok(r.ok && r.revealed, JSON.stringify(r));
      const cv = covers(d);
      assert.strictEqual(cv.length, 1, '배경 덮개 하나');
      const th = w.bounds.y1 - w.bounds.y0, ch = cv[0].bounds.y1 - cv[0].bounds.y0, cw = cv[0].bounds.x1 - cv[0].bounds.x0;
      assert.ok(ch <= th * 3 && cw <= (w.bounds.x1 - w.bounds.x0) * 3, `덮개는 낱말 크기(${JSON.stringify(cv[0].bounds)} vs 낱말 ${JSON.stringify(w.bounds)})`);
      d.close();
    }
    // (나) 스캐너가 세로 문서를 가로 그림 + /Rotate 270으로 저장한 쪽 — OCR 글자는 쪽 좌표에서 세로로 흐른다(회전 글자)
    {
      const src = await open(scan.bytes), raw = src._renderRaw(0, 150 / 72); src.close();
      const W = raw.w, H = raw.h, data = Buffer.alloc(W * H * 4);
      // 시계 방향 90°로 돌린 가로 그림(H×W): 새 (x, y) = 원래 (y, H−1−x). 쪽을 270° 돌려 보이면 다시 바로 선다
      for (let y = 0; y < W; y++) for (let x = 0; x < H; x++) { const s = (H - 1 - x) * raw.stride + y * 4; raw.data.copy(data, (y * H + x) * 4, s, s + 4); }
      const d0 = await open(buildPdf({ pages: [{ w: 842, h: 595, content: '' }] }));
      d0.insertImage(0, { kind: 'rgba', data, width: H, height: W, quality: 90 }, { x: 0, y: 0, w: 842, h: 595 });
      d0.rotatePages([0], 270);
      const d = await open(d0.save()); d0.close();
      assert.strictEqual(d.pageSize(0).rotation, 3);
      const { r, lines } = await ocrDocPage(d, 0);
      assert.strictEqual(r.orientation, 0, '쪽 회전대로 그리면 바로 선 글');
      d.addOcrLayers([{ i: 0, lines }], { mode: 'search' });
      const words = d.objects(0).filter((o) => o.ocr === 'search');
      const title = words.slice(0, lines[0].words.length); // 첫 줄(제목) 낱말들
      assert.ok(title.length >= 3 && similarity(title.map((o) => o.text).join(''), LINES[0][0]) >= 0.85, `제목 줄 낱말: ${title.map((o) => o.text).join(' ')}`);
      const before = whiteShare(d._renderRaw(0, 0.5));
      const m = maskParts(d, 0, title.map((o) => ({ idx: o.idx, from: 0, to: o.text.length })));
      assert.ok(m.ok && !m.skipped.length, JSON.stringify(m));
      const cv = covers(d);
      assert.ok(cv.length >= 1 && cv.every((o) => o.color.slice(0, 3).every((v) => v === 0)), `덮개는 검은 줄 덮개뿐(흰 배경 덮개 없음): ${JSON.stringify(cv.map((o) => [o.color, o.bounds]))}`);
      assert.ok(cv.every((o) => o.bounds.x1 - o.bounds.x0 < 60), '줄 덮개는 줄 높이만큼(쪽 폭으로 번지지 않는다)');
      assert.strictEqual(d.objects(0).filter((o) => o.type === 'image').length, 1, '스캔 그림은 그대로');
      const after = whiteShare(d._renderRaw(0, 0.5));
      assert.ok(after <= before + 0.005, `쪽이 하얘지지 않는다(흰 비율 ${before.toFixed(3)} → ${after.toFixed(3)})`);
      assert.strictEqual(d.find(0, '독서').length, 0, '가린 제목 글자는 텍스트에서 빠졌다');
      assert.ok(d.find(0, 'quick').length >= 1, '다른 줄 글자는 그대로');
      d.close();
    }
    lap('검색용 글자 고치기·가리기가 스캔 그림을 지우지 않음(보통 쪽·회전한 쪽) 검사 통과');
  }

  // A rotated scan stores horizontal words on the PDF y-axis. A search-only
  // typo correction must not change a single pixel, even after reopening.
  {
    const { groupLines } = require('./text-grouping');
    const d = await open(buildPdf({ pages: [{ w: 842, h: 595, content: '' }] }));
    d.rotatePages([0], 270);
    const line = { o: [680, 480], u: [0, -1], v: [1, 0], w: 146, h: 12,
      words: [{ text: '웰할인프로그램', t0: 0, t1: 86, conf: 57 }, { text: '등록을', t0: 90, t1: 134 }] };
    d.addOcrLayers([{ i: 0, lines: [line, { ...line, o: [663, 480] }] }]);
    const e = await open(d.save()); d.close();
    const boxes = groupLines(e.objects(0), { mergeStyledRuns: true, ocrWords: true });
    assert.strictEqual(boxes.length, 4);
    const obj = boxes[0].objs[0];
    assert.strictEqual(obj.ocrConfidence, 57);
    const before = e._renderRaw(0, 2);
    assert.ok(e.correctOcr(0, obj.idx, '웹할인프로그램').ok);
    const f = await open(e.save()); e.close();
    assert.ok(f._renderRaw(0, 2).data.equals(before.data));
    assert.strictEqual(f.find(0, '웹할인프로그램').length, 1);
    assert.strictEqual(f.find(0, '웰할인프로그램').length, 1);
    assert.strictEqual(f.setText(0, obj.idx, '첫줄\n둘째줄').ok, false);
    assert.strictEqual(f.fitText(0, obj.idx, '아주긴문장'.repeat(8), 500, 'wrap').ok, false);
    const edit = f.fitText(0, obj.idx, '웹할인프로그램', 500, 'wrap');
    assert.ok(edit.ok && edit.revealed);
    const g = await open(f.save()); f.close();
    const fixed = g.objects(0)[edit.idx];
    assert.strictEqual(fixed.ocr, 'fixed');
    assert.ok(iou(fixed.bounds, obj.bounds) > 0.99);
    assert.strictEqual(g.find(0, '등록을').length, 2);
    assert.ok(g.setText(0, fixed.idx, '웹할인').ok);
    assert.strictEqual(g.objects(0).filter((x) => x.mask).length, 1);
    g.close();
    lap('회전 표의 낱말 분리·인식만 교정·보이는 글자 수정·재편집 검사 통과');
  }

  // ── 4. 라우트(진짜 PDFium): 상태 · 문서 OCR(진행·취소·실행 취소) · 찾기 · 영역 인식·넣기 · 일괄 처리 ─────────
  const { _test } = require('./server.js');
  {
    const line = { o: [0, 0], u: [1, 0], v: [0, 1], h: 8, w: 90,
      words: ['A', 'B', 'C', 'D', 'E'].map((text, i) => ({ text, t0: 20 * i, t1: 20 * i + 10, conf: i === 3 ? 10 : 91 })) };
    const result = _test.imageTextOnly({ lines: [line], orientation: 90 }, [
      { type: 'image', bounds: { x0: 0, y0: 0, x1: 79, y1: 15 } },
      { type: 'text', text: 'B', bounds: { x0: 20, y0: 0, x1: 30, y1: 10 } },
    ]);
    assert.deepStrictEqual(result.lines.map((l) => [l.text, l.o, l.w, l.words[0].t0]), [['A', [0, 0], 10, 0], ['C', [40, 0], 10, 0]]);
    assert.strictEqual(result.orientation, 0);
    let d = await open(scan.bytes);
    d.addTextBox(0, { text: 'Existing searchable page title', x: 60, y: 355, size: 16 });
    const pixels = d._renderRaw(0, 1).data;
    const read = (fillImages) => _test.ocrDoc(d, [0], { skipText: true, fillImages, dpi: 200 }, async () => true, () => false);
    assert.strictEqual((await read(false)).skipped.length, 1);
    const r = await read(true);
    assert.ok(r.pages[0].supplemental && r.pages[0].words > 3);
    assert.ok(!r.pages[0].text.includes('Existing'));
    assert.ok(_test.ocrApplyPages(d, r.pages, 'search').ok);
    const bytes = d.save(); d.close();
    d = await open(bytes);
    assert.ok(pixels.equals(d._renderRaw(0, 1).data));
    assert.strictEqual(d.find(0, 'Existing').length, 1);
    assert.strictEqual((await read(true)).skipped.length, 1);
    d.close();
  }
  const { server, pdfDocs, jobs } = _test;
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  const raw = (method, route, data) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: route }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let body = text; try { body = JSON.parse(text); } catch {} resolve({ status: res.statusCode, body }); });
    });
    req.on('error', reject);
    req.end(data);
  });
  const post = (route, data) => raw('POST', route, JSON.stringify(data));
  const get = (route, q) => raw('GET', route + (q ? '?' + new URLSearchParams(q) : ''));
  try {
    let r = await get('/api/ocr/status');
    assert.strictEqual(r.body.available, true);
    assert.ok(!JSON.stringify(r.body).includes(DIR), '상태에 경로를 싣지 않는다');
    const name = scanFile;
    // 3쪽 문서(같은 스캔 세 쪽)를 만들어 진행·취소를 본다
    const three = await open(scan.bytes); three.insertPdf(1, scan.bytes); three.insertPdf(2, scan.bytes);
    const multi = path.join(DIR, '세쪽.pdf'); fs.writeFileSync(multi, three.save()); three.close();
    const jobId = 'ocr-cancel-1';
    const pending = post('/api/pdf/ocr', { name: multi, langs: ['kor', 'eng'], jobId });
    let seen = null;
    for (let k = 0; k < 200 && !seen; k++) { await new Promise((res) => setTimeout(res, 50)); const j = jobs.get(jobId); if (j && j.done >= 1) seen = { ...j }; }
    assert.ok(seen && seen.total === 4 && /2쪽 글자 인식 중 \(2\/3\)/.test(seen.message), `쪽마다 진행: ${JSON.stringify(seen)}`);
    const progressView = await get('/api/jobs', { id: jobId });
    assert.strictEqual(progressView.body.phase, 'ocr');
    await post('/api/jobs/cancel', { id: jobId });
    r = await pending;
    assert.deepStrictEqual([r.body.cancelled, r.body.ok, r.body.undoLeft], [true, false, 0], `취소하면 문서는 그대로: ${JSON.stringify(r.body)}`);
    assert.strictEqual((await post('/api/pdf/find', { name: multi, query: '독서' })).body.total, 0);
    // 잘못된 입력
    assert.strictEqual((await post('/api/pdf/ocr', { name, langs: ['xx'] })).status, 400);
    assert.strictEqual((await post('/api/pdf/ocr', { name, pages: '9' })).status, 400);
    // 문서 OCR(검색 가능) → 실행 취소 한 번 · 찾기 라우트 · 개인정보 찾기 라우트
    r = await post('/api/pdf/ocr', { name, langs: ['kor', 'eng'], mode: 'search', jobId: 'ocr-2' });
    assert.ok(r.body.ok && r.body.words >= 20 && r.body.undoLeft === 1 && r.body.reloadAll, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual(r.body.pages.map((p) => p.i), [0]);
    r = await post('/api/pdf/find', { name, query: '독서' });
    assert.ok(r.body.total >= 1 && iou(union(r.body.hits[0].rects), scan.truth['독서']) >= 0.5, `찾기 라우트: ${JSON.stringify(r.body).slice(0, 200)}`);
    r = await post('/api/pdf/pii/find', { name, kinds: ['phone'] });
    assert.ok((r.body.matches || []).length >= 1, `개인정보 찾기 라우트: ${JSON.stringify(r.body).slice(0, 200)}`);
    const word = Object.values(pdfDocs).find((entry) => entry.doc.objects(0).some((o) => o.ocr))?.doc.objects(0)
      .find((o) => o.ocr === 'search' && o.text.trim() === '개인정보');
    assert.ok(word);
    r = await post('/api/pdf/ocr-correct', { name, i: 0, idx: word.idx, text: '교정확인' });
    assert.ok(r.body.ok && r.body.undoLeft === 2);
    assert.strictEqual((await post('/api/pdf/find', { name, query: '교정확인' })).body.total, 1);
    assert.ok((await post('/api/pdf/undo', { name })).body.ok);
    assert.strictEqual((await post('/api/pdf/find', { name, query: '교정확인' })).body.total, 0);
    // 다시 하면 글자가 있는 쪽은 건너뛴다
    r = await post('/api/pdf/ocr', { name, langs: ['kor', 'eng'] });
    assert.deepStrictEqual([r.body.ok, r.body.skipped.length, r.body.pages.length], [false, 1, 0], '이미 글자가 있는 쪽은 건너뛴다');
    r = await post('/api/pdf/undo', { name });
    assert.ok(r.body.ok);
    assert.strictEqual((await post('/api/pdf/find', { name, query: '독서' })).body.total, 0, '실행 취소 한 번이면 OCR 글자가 모두 빠진다');
    // 영역 인식: 둘째 줄만 → 읽기만(문서 그대로) → 그 자리에 검색용으로 넣기
    const t = scan.truth['개인정보'];
    const rect = [t.x0 - 6, t.y0 - 6, 400, t.y1 + 6];
    r = await post('/api/pdf/ocr-region', { name, i: 0, rect, langs: ['kor', 'eng'] });
    assert.ok(r.body.ok && similarity(r.body.text, '개인정보 보호법에 따라 처리합니다.') >= 0.8, `영역 인식: ${JSON.stringify(r.body.text)}`);
    assert.ok(!r.body.text.includes('독서') && !r.body.text.includes('quick'), '영역 밖 글은 읽지 않는다');
    assert.strictEqual((await get('/api/pdf/info', { name })).body.undoLeft ?? 0, 0, '영역 인식은 문서를 바꾸지 않는다');
    const region = r.body;
    r = await post('/api/pdf/ocr-apply', { name, i: 0, lines: region.lines, mode: 'search', rect });
    assert.ok(r.body.ok && r.body.words >= 3 && r.body.undoLeft === 1, JSON.stringify(r.body));
    r = await post('/api/pdf/find', { name, query: '개인정보' });
    assert.ok(r.body.total === 1 && iou(union(r.body.hits[0].rects), t) >= 0.5, `영역 넣기 뒤 찾기: ${JSON.stringify(r.body).slice(0, 200)}`);
    assert.strictEqual((await post('/api/pdf/find', { name, query: 'quick' })).body.total, 0, '영역 밖은 그대로');
    r = await post('/api/pdf/ocr-apply', { name, i: 0, lines: region.lines, mode: 'search', rect });
    assert.strictEqual((await post('/api/pdf/find', { name, query: '개인정보' })).body.total, 1, '같은 영역에 다시 넣으면 교체(두 번 찾히지 않음)');
    assert.strictEqual((await post('/api/pdf/ocr-apply', { name, i: 0, lines: [] })).status, 400);
    assert.strictEqual((await post('/api/pdf/ocr-apply', { name, i: 0, lines: [{ o: ['x', 1], words: [] }] })).body.ok, false, '이상한 줄은 넣지 않는다');
    const blank = [60, 100, 170, 115];
    const missed = await post('/api/pdf/ocr-region', { name, i: 0, rect: blank });
    assert.ok(!missed.body.ok && missed.body.manual && !missed.body.lines.length);
    const manual = UM.correctedOcrLines([missed.body.manual], '직접 입력');
    const inserted = await post('/api/pdf/ocr-apply', { name, i: 0, rect: blank, lines: manual, mode: 'edit' });
    assert.ok(inserted.body.ok && inserted.body.covers === 1 && inserted.body.painted === 0);
    assert.strictEqual((await post('/api/pdf/find', { name, query: '직접' })).body.total, 1);
    assert.strictEqual((await post('/api/pdf/ocr-apply', { name, i: 0, rect: blank, lines: manual, mode: 'search' })).status, 409);
    assert.ok((await post('/api/pdf/undo', { name })).body.ok);
    // 일괄 처리: OCR(검색 가능) — 원본은 그대로, 결과 파일은 찾을 수 있다
    const outDir = path.join(DIR, 'out'); fs.mkdirSync(outDir);
    r = await post('/api/pdf/batch', { paths: [scanFile, multi], action: 'ocr', options: { langs: ['kor', 'eng'] }, outDir, nameSuffix: '-OCR', jobId: 'ocr-batch' });
    assert.ok(r.body.ok && r.body.results.length === 2, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual(r.body.results.map((x) => x.pages), [1, 3]);
    for (const x of r.body.results) {
      const out = await open(fs.readFileSync(x.out));
      for (let i = 0; i < out.pageCount; i++) assert.ok(out.find(i, '독서').length >= 1, `${path.basename(x.out)} ${i + 1}쪽 찾기`);
      out.close();
    }
    assert.strictEqual((await open(fs.readFileSync(multi))).pageText(0).trim(), '', '원본은 그대로');
    assert.strictEqual((await post('/api/pdf/batch', { paths: [scanFile], action: 'ocr', options: { langs: [] }, outDir })).status, 400);
    lap('라우트(진행·취소·실행 취소·찾기·개인정보·영역 인식·일괄 처리) 검사 통과');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const k of Object.keys(pdfDocs)) { try { pdfDocs[k].doc.close(); } catch {} delete pdfDocs[k]; }
  }

  // ── 5. 기울어진 스캔(2°): tesseract가 기울기를 재서 세우고, 보이지 않는 글자도 같은 기울기로 겹친다 ─────────
  {
    const sk = await syntheticScan({ deg: 2 });
    const d = await open(sk.bytes);
    const { r, lines } = await ocrDocPage(d, 0);
    assert.ok(Math.abs(Math.abs(r.angle) - 2) <= 0.6, `기울기 ${r.angle}°`);
    const got = r.lines.map((l) => l.text);
    assert.ok(Math.max(...got.map((g2) => similarity(g2, LINES[1][0]))) >= 0.8, `기울어진 줄 인식: ${JSON.stringify(got)}`);
    d.addOcrLayers([{ i: 0, lines }], { mode: 'search' });
    const o = d.objects(0).find((x) => x.ocr && x.text.trim() === 'quick');
    assert.ok(o && Math.abs(Math.atan2(o.matrix[1], o.matrix[0]) * 180 / Math.PI) > 1, `글자 객체도 기울었다: ${o && o.matrix}`);
    // 그림을 2° 돌렸으니 원래 자리(가운데 기준으로 돌린 자리)와 겹친다
    const th = 2 * Math.PI / 180, c = { x: 595 / 2, y: 842 / 2 }, t = sk.truth.quick;
    const rot = (x, y) => { const dx = x - c.x, dy = y - c.y; return [c.x + dx * Math.cos(th) - dy * Math.sin(th), c.y + dx * Math.sin(th) + dy * Math.cos(th)]; };
    const pts = [rot(t.x0, t.y0), rot(t.x1, t.y0), rot(t.x0, t.y1), rot(t.x1, t.y1)];
    const exp = { x0: Math.min(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), x1: Math.max(...pts.map((p) => p[0])), y1: Math.max(...pts.map((p) => p[1])) };
    const hit = union(d.find(0, 'quick')[0].rects);
    assert.ok(iou(hit, exp) >= 0.4, `기울어진 낱말 자리 IoU ${iou(hit, exp).toFixed(2)}`);
    d.close();
    lap(`기울어진 스캔(${r.angle}°) 검사 통과`);
  }

  // ── 6. 패키징 설정: 작업 스레드·인식 데이터·엔진이 asar 밖에, 쓰는 WASM 빌드는 빠지지 않는다 ─────────
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const un = pkg.build.asarUnpack || [];
    for (const p of ['app/ocr-worker.js', 'app/vendor/ocr/**', 'node_modules/tesseract.js/**', 'node_modules/tesseract.js-core/**', 'node_modules/regenerator-runtime/**', 'node_modules/is-url/**', 'node_modules/bmp-js/**', 'node_modules/wasm-feature-detect/**']) assert.ok(un.includes(p), `asarUnpack ${p}`);
    assert.strictEqual(pkg.dependencies['tesseract.js'], '7.0.0', '정확한 판 고정');
    assert.strictEqual(pkg.dependencies['tesseract.js-core'], '7.0.0');
    const files = pkg.build.files;
    assert.ok(files.includes('app/**') && !files.some((f) => /vendor/.test(f) && f.startsWith('!')), 'app/vendor/ocr는 빠지지 않는다');
    // Node 작업 스크립트가 실제로 부르는 엔진 빌드: tesseract.js 7.0.0의 getCore는 OEM 대신 lstmOnly(true)를 받아 언제나 '-lstm'이 없는 빌드를 고른다
    // (실측 2026-10-15: -lstm만 남긴 설치본이 "Cannot find module tesseract-core-relaxedsimd"로 실패) → getCore.js에서 이름을 읽어 그 빌드가 빠지지 않는지 본다
    const getCore = fs.readFileSync(require.resolve('tesseract.js/src/worker-script/node/getCore.js'), 'utf8');
    const loaded = [...getCore.matchAll(/require\('tesseract\.js-core\/([\w-]+)'\)/g)].map((m) => m[1]);
    const used = loaded.filter((v) => !v.endsWith('-lstm'));
    assert.deepStrictEqual(used.sort(), ['tesseract-core', 'tesseract-core-relaxedsimd', 'tesseract-core-simd']);
    for (const v of used) {
      for (const ext of ['.js', '.wasm']) {
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'node_modules', 'tesseract.js-core', v + ext)));
        assert.ok(!files.some((f) => f.startsWith('!') && globRe(f.slice(1)).test(`node_modules/tesseract.js-core/${v}${ext}`)), `${v}${ext}는 패키지에 남는다`);
        assert.ok(files.some((f) => f.startsWith('!') && globRe(f.slice(1)).test(`node_modules/tesseract.js-core/${v}-lstm${ext}`)), `쓰지 않는 ${v}-lstm${ext}는 뺀다`);
      }
    }
    assert.ok(files.includes('THIRD-PARTY-NOTICES.md'));
    const notices = fs.readFileSync(path.join(__dirname, '..', 'THIRD-PARTY-NOTICES.md'), 'utf8');
    for (const [lang, l] of Object.entries(OCR.LANGS)) assert.ok(notices.includes(l.sha256) && notices.includes(`${lang}.traineddata`), `고지문에 ${lang} SHA-256`);
    assert.ok(fs.existsSync(path.join(__dirname, 'vendor', 'ocr', 'LICENSE')), '인식 데이터 라이선스 사본');
    lap('패키징 설정 검사 통과');
  }

  await OCR.shutdown();
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(`OK — v6 Wave E2 글자 인식(설정·네트워크 차단·합성 스캔 인식·보이지 않는 글자 층·편집 가능한 글자·라우트·기울기·패키징) 검사 통과 (${((Date.now() - T0) / 1000).toFixed(1)}초)`);
})().catch(async (e) => { console.error('FAIL', e); try { await OCR.shutdown(); } catch {} process.exitCode = 1; process.exit(1); });
