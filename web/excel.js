(() => {
  const area = document.querySelector('.master-table').parentElement;
  const picker = document.getElementById('excelFile');
  const dialog = document.createElement('dialog');
  dialog.id = 'excelPreview';
  dialog.innerHTML = `
    <header><b></b><label><input type="checkbox"> 仅用非空备注更新已有镜头</label></header>
    <section>
      <label>工作表<select></select></label>
      <label>镜头号列<select></select></label>
      <label>备注列<select></select></label>
    </section>
    <article></article>
    <footer><output></output><button>取消</button><button class="btn-primary">确认导入</button></footer>`;
  document.body.append(dialog);
  const [sheet, ids, notes] = dialog.querySelectorAll('select');
  const [cancel, confirm] = dialog.querySelectorAll('button');
  const update = dialog.querySelector('input');
  const list = dialog.querySelector('article');
  let sheets, episode, rows, header, plan, revision, busy = false;

  function idScore(value) {
    const key = value.replace(/\s/g, '');
    if (/镜头号|镜号|shot(?:id|no|number)?|^sc(?:号|编号)?$/i.test(key)) return 4;
    if (/镜头/.test(key)) return 3;
    return /编号|序号/.test(key) ? 1 : 0;
  }
  const isNote = value => /备注|说明|notes?|remark|描述|要求/i.test(value);
  const looksLikeId = value => /^(?=.*\d)[a-z\d_.-]+$/i.test(value);

  function mapSheet() {
    rows = sheets[sheet.value].rows;
    header = -1;
    let best = 0, id = 0, note = -1;
    rows.slice(0, 60).forEach((row, index) => {
      const n = row.findIndex(isNote);
      row.forEach((value, col) => {
        const score = idScore(value);
        if (!score || col === n || looksLikeId(value)) return;
        const rank = score + (n >= 0 ? 6 : 0) + (row.filter(Boolean).length > 1 ? 3 : 0);
        if (rank > best) {
          best = rank;
          header = index;
          id = col;
          note = n;
        }
      });
    });
    if (rows.length && (header < 0 || (best <= 4 && rows[header].filter(Boolean).length === 1 && !looksLikeId(rows[header + 1]?.[id])))) {
      note = -1;
      const sample = rows.slice(0, 100);
      const counts = rows[0].map((_, i) => sample.reduce((sum, row) =>
        sum + (looksLikeId(row[i]) ? (/^\d+$/.test(row[i]) ? 1 : 2) : 0), 0));
      id = counts.indexOf(Math.max(...counts));
      const first = sample.findIndex(row => looksLikeId(row[id]));
      header = Math.max(-1, first - 1);
      if (first > 0) note = rows[header].findIndex(isNote);
    }
    ids.replaceChildren();
    notes.replaceChildren(new Option('不导入备注', -1));
    (rows[0] || []).forEach((_, i) => {
      let col = '';
      for (let k = i + 1; k; k = Math.floor((k - 1) / 26)) col = String.fromCharCode(65 + (k - 1) % 26) + col;
      const label = col + ' · ' + (rows[header]?.[i] || rows[header + 1]?.[i] || '').slice(0, 32);
      ids.add(new Option(label, i));
      notes.add(new Option(label, i));
    });
    ids.value = id;
    notes.value = note;
    preview();
  }

  function preview() {
    revision = db;
    const existing = new Map(getEpShots(episode).map(item => [item.id, item]));
    const seen = new Set();
    plan = [];
    list.replaceChildren();
    let created = 0, changed = 0;
    for (const row of rows.slice(header + 1)) {
      const id = row[ids.value];
      if (!id || seen.has(id) || id === rows[header]?.[ids.value] ||
          (!looksLikeId(id) && idScore(id)) || /[\\/:*?"<>|\x00-\x1f]|^\.+$|^(合计|总计|小计)$/.test(id)) continue;
      seen.add(id);
      const note = row[notes.value] || '';
      const old = existing.get(id);
      const change = old && update.checked && note && old.note !== note;
      if (!old) created++;
      if (change) changed++;
      if (!old || change) plan.push({ id, note, old });
      const line = document.createElement('div');
      for (const text of [id, note, !old ? '新建' : change ? '已存在 · 更新备注' : '已存在 · 跳过']) {
        const cell = document.createElement('span');
        cell.textContent = text;
        line.append(cell);
      }
      list.append(line);
    }
    const skipped = seen.size - plan.length;
    dialog.querySelector('output').textContent = ids.value === notes.value ? '请选择不同的列' :
      seen.size ? `新建 ${created} · 更新备注 ${changed} · 跳过已有 ${skipped}` : '未找到有效镜头';
    confirm.disabled = !seen.size || ids.value === notes.value;
  }

  sheet.onchange = mapSheet;
  ids.onchange = notes.onchange = update.onchange = preview;
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => {
    sheets = rows = plan = revision = null;
    list.replaceChildren();
  };
  confirm.onclick = async () => {
    if (!isAdmin() || getActiveEpisode() !== episode) return dialog.close();
    if (revision !== db || writeQueue) {
      preview();
      dialog.querySelector('output').textContent = '数据已变化，请核对后再次确认';
      return;
    }
    const summary = dialog.querySelector('output').textContent;
    for (const { id, note, old } of plan) {
      if (old) old.note = note;
      else db.shots.push(createEpisodeShot(id, episode, note));
    }
    const save = plan.length > 0;
    dialog.close();
    if (!save || await pushState()) showToast('本集导入完成', summary);
  };

  function open(file) {
    if (!file || busy || dialog.open || !isAdmin()) return;
    if (!/\.xlsx?$/i.test(file.name) || file.size > 30 * 1024 * 1024)
      return showToast('无法导入', '请选择 30 MB 以内的 .xls 或 .xlsx 文件');
    episode = getActiveEpisode();
    busy = true;
    const worker = new Worker('excel-worker.js');
    const timeout = setTimeout(() => finish({ error: '解析超时，请拆分表格' }), 30000);
    function finish(result) {
      clearTimeout(timeout);
      worker.terminate();
      busy = false;
      if (result.error) return showToast('解析失败', result.error);
      if (episode !== getActiveEpisode()) return showToast('导入取消', '当前集数已切换');
      sheets = result.sheets;
      const first = sheets.findIndex(item => item.rows.length);
      if (first < 0) return showToast('无法导入', '工作簿为空');
      sheet.replaceChildren(...sheets.map((item, i) => new Option(item.name, i)));
      sheet.value = first;
      update.checked = false;
      dialog.querySelector('b').textContent = episode + ' · 导入预览';
      mapSheet();
      dialog.showModal();
    }
    worker.onmessage = e => finish(e.data);
    worker.onerror = () => finish({ error: '无法加载 Excel 解析器' });
    file.arrayBuffer().then(data => worker.postMessage(data, [data])).catch(() => finish({ error: '无法读取文件' }));
  }

  document.getElementById('importExcel').onclick = () => picker.click();
  picker.onchange = () => { open(picker.files[0]); picker.value = ''; };
  const clear = () => area.classList.remove('excel-hover');
  area.addEventListener('dragleave', e => { if (!area.contains(e.relatedTarget)) clear(); });
  document.addEventListener('drop', clear, true);
  document.addEventListener('dragend', clear, true);
  for (const type of ['dragenter', 'dragover', 'drop']) {
    area.addEventListener(type, e => {
      const file = [...e.dataTransfer.files].find(f => /\.xlsx?$/i.test(f.name));
      if (!file && (type === 'drop' || ![...e.dataTransfer.items].some(item => /ms-excel|spreadsheetml/i.test(item.type)))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!isAdmin()) return;
      if (type === 'drop') open(file);
      else area.classList.add('excel-hover');
    }, true);
  }
})();

async function exportEpisode(episode, shots, issuesOnly) {
  if (!window.ExcelJS) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/exceljs.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('无法加载 Excel 组件'));
      document.head.append(script);
    });
  }
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('氛围帧拍屏检查', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.addRow(['分集', '镜头号', '氛围帧制作人', '拍屏检查状态', '意见正文', '截图']);
  sheet.getRow(1).font = { bold: true };
  [16, 26, 20, 26, 55, 44].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
  for (const shot of shots) {
    if (issuesOnly && shot.precheck?.status !== 'rework') continue;
    const issues = shot.precheck?.history.filter(entry => entry.status === 'rework') || [];
    for (const issue of issues.length ? issues : [{}]) {
      for (const url of issue.images?.length ? issue.images : [null]) {
        const row = sheet.addRow([episode, shot.id, getAssignee(shot, 'image'), precheckLabel(shot) || '—', issue.comment || '']);
        row.alignment = { wrapText: true, vertical: 'middle' };
        if (!url) continue;
        row.height = 138;
        const image = new Image();
        image.src = url;
        try {
          await image.decode();
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          const id = book.addImage({ base64: canvas.toDataURL(), extension: 'png' });
          const fit = Math.min(280 / image.width, 176 / image.height);
          sheet.addImage(id, { tl: { col: 5, row: row.number - 1 },
            ext: { width: image.width * fit, height: image.height * fit }, editAs: 'oneCell' });
        } catch {
          row.getCell(6).value = { text: '截图无法嵌入，点击查看原图', hyperlink: image.src };
        }
      }
    }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([await book.xlsx.writeBuffer()], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  }));
  link.download = episode + (issuesOnly ? '-拍屏检查返修' : '-全部镜头') + '.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

document.getElementById('exportExcel').onclick = async function () {
  this.disabled = true;
  try {
    await exportEpisode(getActiveEpisode(), getEpShots(), document.getElementById('exportScope').value === 'precheck');
  } catch (error) {
    showToast('导出失败', error.message);
  } finally {
    this.disabled = false;
  }
};
