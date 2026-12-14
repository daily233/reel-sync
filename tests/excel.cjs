// Run node tests/excel.cjs with playwright-core and Chromium installed.
const { chromium } = require('playwright-core');
const XLSX = require('@e965/xlsx');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reelsync-test-'));
process.env.REELSYNC_DATA_DIR = dir;
process.env.PORT = '0';
const { startServer } = require('../server');
let url;
const state = async () => (await fetch(url + '/api/state')).json();

async function test(browser) {
  url = 'http://127.0.0.1:' + await startServer();
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'reelsync.json'), 'utf8'));
  const admin = { name: '测试', phone: '13800000000', password: 'test-only' };
  require('../server').addHostAdmin(admin);
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  const [a, b] = pages;
  const frames = [];
  b.on('websocket', socket => socket.on('framereceived', frame => frames.push(frame.payload)));
  for (const page of pages) {
    page.setDefaultTimeout(5000);
    page.on('pageerror', console.error);
    await page.goto(url);
    await page.fill('#loginPhone', admin.phone);
    await page.fill('#loginPassword', admin.password);
    await page.click('#btnConfirmLogin');
    await page.waitForSelector('#importExcel');
  }
  const prefix = 'SC' + Date.now();
  const dialog = a.locator('#excelPreview');
  for (const ext of ['xlsx', 'xls']) {
    const id = prefix + ext + '_02';
    const second = prefix + ext + '_01';
    const book = XLSX.utils.book_new();
    const add = (name, rows) => XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
    add('空', []);
    add('分镜', [['拍摄计划'], [], ['序号', '制作备注', '场次/镜号'], [1, '雨天', id],
      [2, '重复', id], [3, '保留', second], ['序号', '制作备注', '场次/镜号']]);
    add('备用', [[id, '夜景'], [second, '']]);
    const buffer = XLSX.write(book, { type: 'buffer', bookType: ext });
    assert.equal(buffer[0], ext === 'xls' ? 0xd0 : 0x50);
    const name = 'test.' + ext;
    const transfer = await a.evaluateHandle(({ bytes, name }) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], name));
      return data;
    }, { bytes: [...buffer], name });
    const target = a.locator('.master-table').first();
    await target.dispatchEvent('dragover', { dataTransfer: transfer });
    await a.waitForSelector('.excel-hover');
    await target.dispatchEvent('drop', { dataTransfer: transfer });
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator('select').evaluateAll(items => items.map(i => i.value)), ['1','2','1']);
    assert.equal(await dialog.locator('article div').count(), 2);
    assert.match(await dialog.innerText(), /雨天/);
    await dialog.getByText('确认导入').click();
    for (const page of pages) await page.locator(`[data-col="id"][data-shot="${id}"]`).getByText('雨天').waitFor();
    assert(frames.some(frame => frame.includes(id)));
    await a.reload();
    await a.locator(`[data-col="id"][data-shot="${id}"]`).getByText('雨天').waitFor();
    const before = await state();
    assert.deepEqual(before.shots.slice(-2).map(item => item.id), [id, second]);
    const choose = async () => {
      const chooser = a.waitForEvent('filechooser');
      await a.click('#importExcel');
      await (await chooser).setFiles({ name, buffer, mimeType: 'application/octet-stream' });
      await dialog.waitFor();
    };
    await choose();
    assert.match(await dialog.innerText(), /已存在 · 跳过/);
    await dialog.getByText('确认导入').click();
    assert.equal((await state())._rev, before._rev);
    await choose();
    await dialog.locator('select').first().selectOption('2');
    await dialog.locator('select').last().selectOption('1');
    await dialog.locator('input').check();
    await dialog.getByText('确认导入').click();
    await b.locator(`[data-col="id"][data-shot="${id}"]`).getByText('夜景').waitFor();
    const after = await state();
    assert.equal(after.shots.find(item => item.id === second).note, '保留');
    const items = after.shots.filter(item => item.id === id);
    assert.equal(items.length, 1);
    assert.equal(items[0].note, '夜景');
    assert.equal(saved().shots.find(item => item.id === id).note, '夜景');
    console.log(ext, 'passed');
  }
}

chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] })
  .then(browser => test(browser).finally(() => browser.close()))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    fs.rmSync(dir, { recursive: true });
    process.exit();
  });
