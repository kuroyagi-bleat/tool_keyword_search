// ====== 固定URL一覧（編集してください） ======
const URLS = [
  // JSON
  { label: "JSON", url: "https://dummy/dummy.json" },
  // ZIP（中に .mxlを想定）
  { label: "ZIP", url: "https://dummy/dummy.zip" }
];

// ====== UI refs ======
const $ = (sel) => document.querySelector(sel);
const urlsWrap = $('#urls');
const keywordsInput = $('#keywords');
const ciInput = $('#ci');
const regexInput = $('#regex');
const ctxInput = $('#ctx');
const runBtn = $('#run');
const exportBtn = $('#export');
const statusEl = $('#status');
const resultEl = $('#result');

// URLチェックボックス描画
URLS.forEach((item, i) => {
  const div = document.createElement('div');
  div.className = 'url-item';
  div.innerHTML = `
    <label>
      <input type="checkbox" class="u" data-index="${i}" ${i === 0 ? 'checked' : ''} />
      <code>${escapeHtml(item.label)}</code>
    </label>
    <span class="muted">${escapeHtml(item.url)}</span>
  `;
  urlsWrap.appendChild(div);
});

// 検索結果（書き出し用）保持
let lastExport = null; // { generatedAt, keywords:[], summary:{kw->total}, details:{kw->[ {file, count, hits:[{line, col, before[], text, after[]}] } ] } }

runBtn.addEventListener('click', async () => {
  const selected = [...document.querySelectorAll('input.u:checked')].map(el => URLS[+el.dataset.index]);
  const ctxLines = Math.max(0, Math.min(10, Number(ctxInput.value || 2)));

  const keywords = parseKeywords(keywordsInput.value);
  if (keywords.length === 0) return showStatus('キーワードを1つ以上入力してください。', true);
  if (selected.length === 0) return showStatus('少なくとも1件のURLを選択してください。', true);

  const caseInsensitive = ciInput.checked;
  const useRegex = regexInput.checked;

  try {
    runBtn.disabled = true;
    exportBtn.disabled = true;
    resultEl.innerHTML = '';
    showStatus('取得・検索中…');

    // キーワードごとの RegExp（テキスト用）
    const regs = keywords.map(kw => ({
      kw,
      re: buildTextPattern(kw, { caseInsensitive, useRegex })
    }));

    // 1) すべてのURLを1回ずつ取得してテキスト化
    const allTexts = [];
    for (const { label, url } of selected) {
      const one = await loadUrlAsTexts(url);
      // one.texts: [{name, text}]
      allTexts.push({ label, url, texts: one.texts });
    }

    // 2) キーワード×ファイルの行検索
    const perKeyword = {}; // kw -> { total, files:[{file, count, hits:[]}] }
    for (const { kw, re } of regs) {
      let total = 0;
      const files = [];

      for (const u of allTexts) {
        // ひとつのURLが複数テキスト（zipの各エントリ）を持ちうる
        for (const t of u.texts) {
          const hits = searchTextWithContext(t.text, re, { ctx: ctxLines });
          if (hits.length > 0) {
            total += hits.length;
            files.push({ file: t.name, count: hits.length, hits });
          }
        }
      }
      perKeyword[kw] = { total, files };
    }

    // 3) 画面表示（キーワード×件数のサマリ）
    renderSummary(perKeyword);

    // 4) 書き出し用オブジェクトを保持
    lastExport = {
      generatedAt: new Date().toISOString(),
      keywords,
      summary: Object.fromEntries(keywords.map(k => [k, perKeyword[k].total])),
      details: Object.fromEntries(keywords.map(k => [k, perKeyword[k].files]))
    };

    const grandTotal = keywords.reduce((a, k) => a + (perKeyword[k].total || 0), 0);
    exportBtn.disabled = grandTotal === 0;
    showStatus(grandTotal ? `✅ 見つかりました（合計${grandTotal}件）` : '❌ 見つかりませんでした。', !grandTotal);

  } catch (err) {
    console.error(err);
    exportBtn.disabled = true;
    showStatus('エラーが発生しました。', true);
    resultEl.innerHTML = `<div class="error">${escapeHtml(String(err.stack || err.message || err))}</div>
<p class="muted">• URL/権限/CORS/認証を確認してください。</p>`;
  } finally {
    runBtn.disabled = false;
  }
});

exportBtn.addEventListener('click', async () => {
  if (!lastExport) return;
  try {
    const text = buildExportText(lastExport, { ctx: Number(ctxInput.value || 2) });
    const filename = makeExportFilename();
    await downloadText(filename, text);
    showStatus(`📝 出力しました：${filename}`);
  } catch (e) {
    console.error(e);
    showStatus('書き出しに失敗しました。', true);
  }
});

// ====== 取得＆テキスト化 ======

/**
 * URLの内容をテキスト配列に変換して返す
 * - 非ZIP: 1要素 [{name:url, text}]
 * - ZIP: .xml のみ展開 [{name:'zip://...!/path.xml', text}]
 */
async function loadUrlAsTexts(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Fetch failed: ${res.status} ${res.statusText}`);

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const isZip = ct.includes('application/zip') || /\.zip(\?|#|$)/i.test(url);

  if (isZip) {
    const ab = await res.arrayBuffer();
    const out = await extractZipXmlTexts(ab, url);
    return { texts: out };
  } else {
    const text = await res.text(); // JSON/XML/プレーン問わず行検索用にテキスト扱い
    return { texts: [{ name: url, text }] };
  }
}

/** ZIP（ArrayBuffer）から .xml ファイルをテキスト抽出（UTF-8前提・必要ならエンコ判定を追加） */
async function extractZipXmlTexts(arrayBuffer, url) {
  const { entries } = await unzipit.unzip(arrayBuffer);
  const out = [];
  for (const [name, entry] of Object.entries(entries)) {
    if (!/\.xml$/i.test(name)) continue;
    const text = await entry.text();
    out.push({ name: `zip://${url}!/${name}`, text });
  }
  return out;
}

// ====== 行検索（ヒット行＋前後行） ======

/**
 * 与えたテキスト全体を行分割し、RegExpにマッチする各行を
 * { line, col, before[], text, after[] } で返す
 */
function searchTextWithContext(text, re, { ctx = 2 } = {}) {
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // フラグ維持して毎回新しいRegExpを生成（lastIndexの副作用を避ける）
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : (re.flags + 'g'));
    let m;
    while ((m = r.exec(line)) !== null) {
      const before = lines.slice(Math.max(0, i - ctx), i);
      const after  = lines.slice(i + 1, Math.min(lines.length, i + 1 + ctx));
      hits.push({
        line: i + 1,
        col: m.index + 1,
        before,
        text: line,
        after
      });
      if (m[0].length === 0) r.lastIndex++; // 空マッチ回避
    }
  }
  return hits;
}

// ====== 表示・書き出し ======

function renderSummary(perKeyword) {
  // サマリテーブル
  const rows = Object.entries(perKeyword).map(([kw, v]) =>
    `<tr><td><code>${escapeHtml(kw)}</code></td><td>${v.total}</td></tr>`
  ).join('');
  resultEl.innerHTML = `
    <h3 style="margin:6px 0;">サマリ（キーワード別 ヒット件数）</h3>
    <table>
      <thead><tr><th>キーワード</th><th>件数</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="2" class="muted">（ヒットなし）</td></tr>'}</tbody>
    </table>
  `;
}

function buildExportText(data, { ctx = 2 } = {}) {
  const lines = [];
  lines.push(`# Search Results`);
  lines.push(`Generated: ${data.generatedAt}`);
  lines.push(`Context lines: ±${ctx}`);
  lines.push('');

  // Summary
  lines.push(`## Summary (total hits per keyword)`);
  for (const kw of data.keywords) {
    lines.push(`- ${kw}: ${data.summary[kw] || 0}`);
  }
  lines.push('');

  // Details
  lines.push(`## Details`);
  for (const kw of data.keywords) {
    lines.push(`\n### Keyword: ${kw}`);
    const files = data.details[kw] || [];
    if (files.length === 0) {
      lines.push(`(no hits)`);
      continue;
    }
    for (const f of files) {
      lines.push(`\n- File: ${f.file}`);
      lines.push(`  Hits: ${f.count}`);
      f.hits.forEach((h, idx) => {
        lines.push(`  --- hit #${idx + 1} at line ${h.line}, col ${h.col}`);
        // 前後行を [行番号] 形式で出力、ヒット行は >> を付ける
        const start = h.line - h.before.length;
        h.before.forEach((ln, i) => lines.push(`  [${start + i}] ${ln}`));
        lines.push(`  >> [${h.line}] ${h.text}`);
        h.after.forEach((ln, i) => lines.push(`  [${h.line + i + 1}] ${ln}`));
      });
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  // downloads API を使う（権限あり）。失敗時は <a download> にフォールバック
  try {
    await new Promise((resolve, reject) => {
      chrome.downloads.download({ url, filename, saveAs: true }, (id) => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve(id);
      });
    });
  } catch (e) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

function makeExportFilename() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = `search_results_${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
  return name;
}

// ====== ユーティリティ ======

function parseKeywords(raw) {
  return raw
    .split(/\r?\n|,/)          // 行 or カンマ区切り
    .map(s => s.trim())
    .filter(Boolean);
}

function buildTextPattern(q, { caseInsensitive, useRegex }) {
  let src = q;
  if (!useRegex) src = escapeRegex(q);
  // Unicode対応+複数ヒット:g、大小無視:i（必要に応じて）
  const flags = `gu${caseInsensitive ? 'i' : ''}`;
  return new RegExp(src, flags);
}

function showStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.className = isError ? 'ng' : 'ok';
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
