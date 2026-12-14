importScripts('/sheetjs.js');

onmessage = ({ data }) => {
  try {
    const book = XLSX.read(data, { type: 'array', cellHTML: false });
    let budget = 1000000;
    const sheets = book.SheetNames.map(name => {
      const sheet = book.Sheets[name];
      if (!sheet?.['!ref']) return { name, rows: [] };
      const { s, e } = XLSX.utils.decode_range(sheet['!ref']);
      budget -= (e.r - s.r + 1) * (e.c + 1);
      if (budget < 0) throw Error('表格超过 100 万个单元格，请拆分后导入');
      const rows = XLSX.utils.sheet_to_json(sheet, {
        header: 1, raw: false, blankrows: false, defval: '',
        range: { s: { r: s.r, c: 0 }, e }
      }).map(row => row.map(value => String(value).trim())).filter(row => row.some(Boolean));
      return { name, rows };
    });
    postMessage({ sheets });
  } catch (error) {
    postMessage({ error: error.message });
  }
};
