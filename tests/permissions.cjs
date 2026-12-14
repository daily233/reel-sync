// Run node tests/permissions.cjs with playwright-core and Chromium installed.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reelsync-permissions-'));
process.env.REELSYNC_DATA_DIR = dir;
process.env.PORT = '0';

const users = ['image', 'video', 'vfx', 'lead', 'admin', 'reviewer'].map((name, i) => ({
  id: name === 'admin' ? 'u_admin' : name, name, phone: String(13800000000 + i),
  password: 'test-only', status: 'approved',
  perms: [{ imgMake: true }, { vidMake: true }, { vidMake: true }, { imgReview: true }, { all: true }, { imgReview: true, vidReview: true }][i]
}));
const recovery = process.argv[2];
if (recovery) {
  users[0].perms = { manage: true, all: false };
  users.find(u => u.id === 'u_admin').perms = recovery === 'fallback'
    ? { all: false, manage: false }
    : { all: false, manage: true, imgMake: false, imgReview: true, vidMake: true, vidReview: true };
  if (recovery === 'preset') users[1].perms = { all: true };
}
const cell = status => ({ status, version: 0, history: [], files: [], latestImages: [], latestComment: '' });
const shots = ['image', 'video', 'vfx'].map(id => ({
  id, uid: id, episode: 'EP401', note: '', hasVfx: id === 'vfx',
  imgAssignee: id, vidAssignee: id, vfxAssignee: id,
  stages: {
    draft: { image: cell('todo'), video: cell(id === 'video' ? 'upscale_1080' : 'todo') },
    screening: { image: cell('locked'), video: cell('locked') },
    director: { image: cell('locked'), video: cell('locked') }
  },
  vfx: { draft: cell('todo') },
  ly: { folder: id, markedFrames: [], frames: [], totalFrames: 48, animFixState: 'none' }
}));
// A resettable shot isolates permission failures from invalid state transitions.
shots[1].assignmentHistory = ['video', undefined, 'image'].map(track => ({ track, assignee: 'video', user: 'admin' }));
shots[2].precheck = { status: 'started', history: [] };
shots[0].stages.draft.image.history.push(
  { action: '审核返修', comment: '旧意见一', images: [] },
  { action: '审核返修', comment: '旧意见二', images: [] }
);
fs.writeFileSync(path.join(dir, 'reelsync.json'), JSON.stringify({
  users, shots, config: { episode: 'EP401', episodes: ['EP401'], imageRoot: path.join(dir, 'images'),
    videoRoot: path.join(dir, 'videos'), historyRoot: path.join(dir, 'history'), lyRoot: dir, commentImageRoot: path.join(dir, 'comments'), commentImagePreviousRoots: [path.join(dir, 'old')] }
}));

async function test(browser) {
  const url = 'http://127.0.0.1:' + await require('../server').startServer();
  const state = async () => (await fetch(url + '/api/state')).json();
  if (recovery) {
    const before = await state();
    const primary = data => data.users.find(u => u.id === 'u_admin');
    assert.equal(primary(before).canRestoreAll, undefined);
    assert.equal(primary(before).perms.all, false);
    const manager = await browser.newContext();
    assert.equal((await manager.request.post(url + '/api/login', { data: users[0] })).status(), 200);
    before.users.find(u => u.id === 'image').perms.all = true;
    assert.equal((await manager.request.post(url + '/api/state', {
      data: { nextState: before, baseRev: before._rev }
    })).status(), 403);
    await manager.close();

    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(url);
    await page.fill('#loginPhone', primary(before).phone);
    await page.fill('#loginPassword', 'test-only');
    await page.click('#btnConfirmLogin');
    await page.waitForSelector('#masterTableBody td[data-col="id"]');
    await page.locator('#btnViewManage').dispatchEvent('click');
    const self = page.locator('#memberListWrap tr:has(input[value="admin"])');
    const saved = page.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
    if (recovery === 'fallback') await page.click('#btnRestoreAll');
    else if (recovery === 'preset') await self.locator('select').selectOption({ label: '管理员' });
    else await self.locator(`[data-perm="${recovery}"]`).check();
    assert.equal((await saved).status(), 200);
    await page.waitForFunction(() => !writeQueue);
    assert.equal(await self.locator('select').inputValue(), '管理员');
    assert.equal(primary(await state()).perms.all, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'reelsync.json'), 'utf8'));
    assert.equal(primary(persisted).perms.all, true);
    assert.equal(persisted.users.find(u => u.id === 'image').perms.all, false);
    return;
  }
  const checkLimited = data => {
    assert(!JSON.stringify(data).includes(dir));
    assert(!JSON.stringify(data).includes(encodeURIComponent(dir)));
    if (data.config) assert.deepEqual(Object.keys(data.config).sort(), ['episode', 'episodes']);
  };
  checkLimited(await state());
  const errors = [];
  const observers = {};
  for (const user of users) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    if (['image', 'video'].includes(user.name)) {
      await page.addInitScript(() => {
        window.notices = [];
        window.reelDesktop = {
          setWindowMode() {},
          notifyShot: task => window.notices.push(task),
          onFocusShot: callback => { window.clickNotice = callback; }
        };
      });
    }
    await page.goto(url);
    await page.fill('#loginPhone', user.phone);
    await page.fill('#loginPassword', user.password);
    await page.click('#btnConfirmLogin');
    const id = user.name;
    const lyPreview = page.locator('td[data-col="id"][data-shot="image"] ~ td .capture-preview');
    const post = (route, data) => page.request.post(url + '/api/' + route, { data });
    await page.waitForSelector('#masterTableBody td[data-col="id"]');
    if (id === 'lead') {
      assert(await lyPreview.evaluate(el => el.classList.contains('ly-empty') && Number(getComputedStyle(el).opacity) < 1));
      assert.match(await lyPreview.innerText(), /无拍屏/);
      assert(await lyPreview.isEnabled());
    }
    const current = await (await page.request.get(url + '/api/state')).json();
    checkLimited(await (await page.request.get(url + '/api/info')).json());
    await page.locator('#btnViewManage').dispatchEvent('click');
    assert(await page.isVisible('#cfgLocalImageDir'));
    if (id === 'admin') {
      assert.equal(current.config.imageRoot, path.join(dir, 'images'));
      await page.waitForFunction(() => document.querySelector('#cfgImageRoot').value.endsWith('images'));
      await page.fill('#cfgCommentImageRoot', path.join(dir, 'new-comments'));
      const saved = page.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
      await page.click('#btnSaveConfig');
      assert.equal((await saved).status(), 200);
      await page.waitForFunction(() => !writeQueue);
      assert.equal((await (await page.request.get(url + '/api/state')).json()).config.commentImageRoot, path.join(dir, 'new-comments'));
    } else {
      checkLimited(current);
      checkLimited(await page.evaluate(() => db));
      assert(await page.isHidden('#sharedDirCard'));
      assert.equal(await page.inputValue('#cfgVideoRoot'), '');
      assert.equal(await page.textContent('#headerPathSummary'), '');
      if (id === 'lead') {
        assert.equal((await post('paths/scan-episodes', { videoRoot: dir })).status(), 403);
        assert.equal((await post('ly/sync', { lyRoot: dir })).status(), 403);
        checkLimited(await (await post('ly/sync', { episode: 'EP401' })).json());
        const folder = path.join(dir, 'EP401', 'MovieRenders', 'image');
        fs.mkdirSync(folder, { recursive: true });
        const frame = path.join(folder, '001.png');
        fs.writeFileSync(frame, 'frame');
        assert.equal((await (await post('ly/sync', { episode: 'EP401' })).json()).synced, 1);
        const synced = await state();
        checkLimited(synced);
        const ref = synced.shots[0].ly.frames[0];
        assert.equal(await (await page.request.get(url + '/api/media?p=' + encodeURIComponent(ref))).text(), 'frame');
        synced.config.imageRoot = '/forged';
        assert.equal((await post('state', { nextState: synced, baseRev: synced._rev })).status(), 200);
        const stored = JSON.parse(fs.readFileSync(path.join(dir, 'reelsync.json')));
        assert.equal(stored.config.imageRoot, path.join(dir, 'images'));
        assert.equal(stored.shots[0].ly.frames[0], frame);
      }
    }
    await page.click('#brandHome');
    if (id === 'lead') {
      await lyPreview.and(page.locator(':not(.ly-empty)')).waitFor();
      assert.equal(await lyPreview.evaluate(el => getComputedStyle(el).opacity), '1');
      assert.doesNotMatch(await lyPreview.innerText(), /无拍屏/);
    }
    if (id === 'image' || id === 'video') {
      const uid = 'video'; // video owns the shot but lacks imgMake
      assert.equal((await post('precheck', { uid: 'vfx', status: 'reset', baseRev: (await state())._rev })).status(), 403);
      for (const status of ['started', 'rework']) {
        assert.equal((await post('precheck', { uid, status, baseRev: (await state())._rev })).status(), 403);
      }
      assert.equal((await post('comment-image?precheck=' + uid, {})).status(), 403);
    }
    if (id === 'image') {
      await page.locator('td.review-cell[data-shot="image"]').getByText(/制作前拍屏检查/).click();
      await page.click('#precheckRework');
      await page.fill('#quickReworkNote', '拍屏穿帮');
      const png = await page.locator('#quickReworkNote').screenshot();
      await page.setInputFiles('#quickReworkFiles', { name: 'ly.png', mimeType: 'image/png', buffer: png });
      const sent = page.waitForResponse(r => r.url().endsWith('/api/precheck'));
      await page.click('#quickReworkSubmit');
      assert.equal((await sent).status(), 200);
      assert.equal(await page.locator('#precheckPanel').count(), 0);
      await page.waitForSelector('#dwHistoryList .review-record .thumb-img');
      assert.match(await page.innerText('#dwHistoryList'), /拍屏穿帮/);
      assert(await page.locator('#visualGrid').evaluate(grid =>
        ['dwActionPanel', 'dwHistoryWrap'].every(id =>
          grid.compareDocumentPosition(document.getElementById(id)) & Node.DOCUMENT_POSITION_FOLLOWING)));
      const checked = (await state()).shots[0];
      assert.equal(checked.assignmentHistory?.length || 0, 0);
      assert.equal(checked.precheck.history[0].images.length, 1);
      const blocked = await page.request.post(url + '/api/upload', { multipart: {
        shotId: 'image', trackKey: 'image', stageKey: 'draft', episode: 'EP401',
        files: { name: 'early.png', mimeType: 'image/png', buffer: png }
      } });
      assert.equal(blocked.status(), 403);
      await page.keyboard.press('Escape');
      await page.waitForSelector('td.review-cell[data-shot="image"] .thumb-img');
      await page.selectOption('#exportScope', 'precheck');
      const download = page.waitForEvent('download');
      await page.click('#exportExcel');
      const book = new (require('exceljs').Workbook)();
      await book.xlsx.readFile(await (await download).path());
      const sheet = book.worksheets[0];
      assert.equal(sheet.rowCount, 2);
      assert.deepEqual(sheet.getRow(2).values.slice(1), ['EP401', 'image', 'image', '拍屏有问题 · 返修', '拍屏穿帮']);
      const [picture] = sheet.getImages();
      assert.equal(picture.range.tl.nativeRow, 1);
      assert.equal(picture.range.tl.nativeCol, 5);
      assert.equal(book.getImage(picture.imageId).buffer.subarray(1, 4).toString(), 'PNG');
      await page.locator('td.review-cell[data-shot="image"]').getByText(/制作前拍屏检查/).click();
      const checkAction = async selector => {
        const response = page.waitForResponse(r => r.url().endsWith('/api/precheck'));
        await page.click(selector);
        assert.equal((await response).status(), 200);
        await page.waitForFunction(() => !reviewRequest);
        return (await state()).shots[0].precheck;
      };
      for (const status of ['rework', 'started']) {
        if (status === 'started') {
          assert.equal((await checkAction('#dwActionPanel #startProduction')).status, status);
        }
        assert.equal(await checkAction('#dwActionPanel #precheckReset'), undefined);
        assert.match(await page.innerText('#dwActionPanel'), /待检查/);
        assert.doesNotMatch(await page.innerText('#dwHistoryList'), /拍屏穿帮/);
        assert.equal(await page.locator('#dwHistoryList .thumb-img').count(), 0);
      }
      await page.click('#dwActionPanel #precheckRework');
      await page.fill('#quickReworkNote', '拍屏穿帮');
      assert.equal((await checkAction('#quickReworkSubmit')).status, 'rework');
      const history = page.locator('#dwHistoryDetails');
      assert.equal(await history.evaluate(el => el.open), true);
      assert.equal(await page.innerText('#dwActionPanel #startProduction'), '通过（开始制作）');
      assert.equal((await checkAction('#startProduction')).status, 'started');
      assert.equal(await history.evaluate(el => el.open), false);
      assert.equal(await page.innerText('#precheckReset'), '撤回/重置拍屏检查');
      const summary = page.locator('td[data-shot="image"] details').filter({ hasText: '拍屏检查意见' });
      assert.equal(await summary.evaluate(el => el.open), false);
      assert.match(await summary.textContent(), /拍屏穿帮/);
      for (const fullscreen of [false, true]) {
        if (fullscreen) await page.click('#btnLyFullscreen');
        else await page.focus('#precheckReset');
        for (const playing of [true, false]) {
          await page.keyboard.press('Space');
          assert.equal(await page.evaluate(() => lyPlaying), playing);
        }
      }
      await page.keyboard.press('Escape');
      await history.locator('summary').click();
      assert(await history.getByText('拍屏穿帮').isVisible());
      assert.equal((await state()).shots[0].stages.draft.image.status, 'todo');
      await page.keyboard.press('Escape');
    }
    const before = await state();
    const baseRev = before._rev;
    const approval = { baseRev, targets: [{ uid: 'image', stage: 'draft' }], status: 'approved' };
    await page.waitForSelector('#masterTableBody td[data-col="id"]');
    await page.locator('#masterTableBody td[data-col="id"]').first().click({ button: 'right' });
    if (id === 'reviewer') {
      await page.keyboard.press('Escape');
      const persisted = uid => JSON.parse(fs.readFileSync(path.join(dir, 'reelsync.json'))).shots.find(s => s.uid === uid);
      const action = async (route, selector) => {
        const response = page.waitForResponse(r => r.url() === url + '/api/reviews/' + route);
        await page.click(selector);
        assert.equal((await response).status(), 200, route);
        await page.waitForFunction(() => !reviewRequest);
      };
      const open = track => page.evaluate(track => openTaskDrawer(track === 'image' ? 'renamed' : track, 'draft', track, true), track);
      const recipient = '[data-recipient="video"]';
      for (const track of ['vfx', 'image', 'video']) {
        if (track === 'image') {
          const reset = await post('reviews/image-status', { ...approval, status: 'todo', baseRev: (await state())._rev });
          assert.equal(reset.status(), 200);
          assert.equal(persisted(track).stages.draft.image.status, 'todo');
          const pending = await post('reviews/image-status', { ...approval, status: 'pending', baseRev: (await state())._rev });
          assert.equal(pending.status(), 200);
          await page.waitForFunction(() => db.shots[0].stages.draft.image.status === 'pending');
        }
        await open(track);
        await page.fill('#dwCommentInput', '审核意见');
        await page.setInputFiles('#cmtImgInput', {
          name: 'review.png', mimeType: 'image/png', buffer: Buffer.from('review')
        });
        await page.waitForFunction(() => commentImages.length === 1 && !selectedTask.pendingCommentUploads);
        if (track === 'vfx') {
          await page.click('#btnApprove');
          await page.waitForSelector(recipient);
          await page.keyboard.press('Escape');
          assert.equal(await page.isVisible(recipient), false);
          await page.click('#btnApprove');
          await action('vfx-approve', recipient);
          assert.equal(persisted(track).vidAssignee, 'video');
        } else {
          const saved = page.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
          await page.click('#btnApprove');
          assert.equal((await saved).status(), 200);
        }
        const read = () => track === 'vfx' ? persisted(track).vfx.draft : persisted(track).stages.draft[track];
        assert.equal(read().status, 'approved');
        assert.match(read().latestComment, /审核意见/);
        await open(track);
        const approved = read();
        assert.equal(approved.latestImages.length, 1);
        assert(await page.isVisible('#btnClearReview'));
        assert.equal(await page.locator('#btnResetReview').count(), 0);
        if (track !== 'vfx') {
          await page.evaluate(() => closeDrawer());
          await page.click(`td[data-batch-field="${track}"][data-shot="${persisted(track).id}"]`, { button: 'right' });
          assert(await page.isVisible('[data-batch-status="clear"]'));
          await action(track + '-status', '[data-batch-status="todo"]');
          const todo = read();
          assert.equal(todo.status, 'todo');
          assert.equal(todo.latestComment, approved.latestComment);
          assert.deepEqual(todo.latestImages, approved.latestImages);
          assert.deepEqual(todo.history.slice(0, -1), approved.history);
          await open(track);
          const response = await post('reviews/' + track + '-status', {
            baseRev: (await state())._rev, targets: [{ uid: track, stage: 'draft' }], status: 'approved'
          });
          assert.equal(response.status(), 200);
          await page.waitForFunction(track => db.shots.find(s => s.uid === track).stages.draft[track].status === 'approved', track);
        }
        const beforeClear = read();
        if (track === 'image') {
          assert.deepEqual(beforeClear.history.slice(0, 2).map(e => e.comment), ['旧意见一', '旧意见二']);
        }
        await action(track + '-status', '#btnClearReview');
        const cleared = read();
        assert.equal(cleared.status, 'todo');
        assert.equal(cleared.latestComment, '');
        assert.deepEqual(cleared.latestImages, []);
        assert.ok(beforeClear.history.filter(entry => entry.comment).length >= 2);
        assert.deepEqual(cleared.history, []);
        if (track === 'video') {
          assert.deepEqual(persisted(track).assignmentHistory.map(entry => entry.track), ['image']);
          assert.doesNotMatch(await page.textContent('#dwHistoryList'), /制作人员变更/);
        }
        assert.deepEqual(cleared.files, beforeClear.files);
        assert.equal(cleared.version, beforeClear.version);
        assert.doesNotMatch(await page.textContent('#dwHistoryList'), /旧意见|审核意见|送审/);
        if (track === 'image') {
          assert.equal(persisted(track).imgAssignee, 'image');
          assert.equal(persisted(track).precheck, undefined);
          assert.ok(cleared.version && cleared.files.length);
          const table = page.locator('td.review-cell[data-shot="renamed"]').filter({ hasText: '制作前拍屏检查' });
          assert.doesNotMatch(await table.innerText(), /旧意见|审核意见|送审|拍屏穿帮/);
          await page.click('#precheckRework');
          await page.fill('#quickReworkNote', '重新检查');
          const sent = page.waitForResponse(r => r.url().endsWith('/api/precheck'));
          await page.click('#quickReworkSubmit');
          assert.equal((await sent).status(), 200);
          await page.waitForFunction(() => !reviewRequest);
          await page.click('#startProduction');
          await page.waitForSelector('#startProduction', { state: 'detached' });
          assert.equal(persisted(track).precheck.status, 'started');
          const reset = page.waitForResponse(r => r.url().endsWith('/api/precheck'));
          await page.click('#dwActionPanel #precheckReset');
          assert.equal((await reset).status(), 200);
          await page.waitForSelector('#startProduction');
          assert.equal(persisted(track).precheck, undefined);
          assert.match(await page.innerText('#dwActionPanel'), /待检查/);
        }
        await page.evaluate(() => closeDrawer());
      }
      await page.click('td[data-col="id"][data-shot="vfx"]', { button: 'right' });
      await page.locator('#shotContextMenu [data-vfx-approve]').dispatchEvent('click', { clientX: 1279, clientY: 719 });
      await page.waitForSelector(recipient);
      assert(await page.locator('#makerPickerMenu').evaluate(menu => {
        const rect = menu.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      }));
      await page.mouse.click(2, 2);
      assert.equal(await page.isVisible(recipient), false);
      await page.click('td[data-batch-field="vfx"][data-shot="vfx"]', { button: 'right' });
      await page.click('#makerPickerMenu [data-vfx-approve]');
      await action('vfx-approve', '[data-recipient="reviewer"]');
      const handed = persisted('vfx');
      assert.equal(handed.vfx.draft.status, 'approved');
      assert.equal(handed.vidAssignee, 'reviewer');
      assert.equal(handed.assignmentHistory.at(-1).assignee, 'reviewer');
      await open('vfx');
      await page.click('[data-edit-review]');
      await page.click('[data-clear-review]');
      await action('comment', '.review-edit-form button[type=submit]');
      const edited = persisted('vfx').vfx.draft;
      assert.equal(edited.latestComment, '');
      assert.deepEqual(edited.latestImages, []);
      assert.equal(edited.history.at(-1).comment, '');
      await action('vfx-status', '#btnClearReview');
      assert.equal(persisted('vfx').vfx.draft.status, 'todo');
      assert.equal(persisted('vfx').vfx.draft.latestComment, '');
      assert.deepEqual(persisted('vfx').stages, handed.stages);
      await page.evaluate(() => closeDrawer());
      assert.equal((await post('reviews/video-status', {
        baseRev: (await state())._rev, targets: [{ uid: 'video', stage: 'draft' }], status: 'rework'
      })).status(), 200);
      await page.waitForFunction(() => db.shots.find(s => s.uid === 'video').stages.draft.video.status === 'rework');
      const feedback = persisted('video').stages.draft.video;
      await page.click('#btnOpenAdvanceStage');
      assert.equal(await page.inputValue('#screeningScope'), 'feedback');
      await action('advance-stage', '#btnConfirmAdvanceStage');
      assert.equal(persisted('video').stages.screening.video.status, 'pending');
      assert.deepEqual(persisted('video').stages.draft.video, feedback);
      assert.equal(persisted('image').stages.screening.video.status, 'locked');

      // Use live canvas streams because the uploaded fixture contains no encoded video.
      await page.evaluate(() => {
        const cell = db.shots.find(s => s.uid === 'video').stages.screening.video;
        cell.version = 2;
        cell.versions = [{ version: 1, files: cell.files }];
        openTaskDrawer('video', 'screening', 'video');
      });
      for (const ids of [['reviewVideo'], ['cmpVidOld', 'cmpVidNew']]) {
        if (ids.length === 2) await page.click('#btnCompareVersion');
        await page.evaluate(ids => {
          for (const id of ids) {
            const canvas = document.createElement('canvas');
            document.getElementById(id).srcObject = canvas.captureStream();
            canvas.getContext('2d').fillRect(0, 0, 10, 10);
          }
        }, ids);
        await page.focus('#dwCommentInput');
        await page.keyboard.press('Space');
        assert.equal(await page.inputValue('#dwCommentInput'), ' ');
        await page.fill('#dwCommentInput', '');
        await page.focus('#btnCompareVersion');
        for (const paused of [false, true]) {
          await page.keyboard.press('Space');
          assert.deepEqual(await page.evaluate(ids => ids.map(id => document.getElementById(id).paused), ids),
            ids.map(() => paused));
        }
      }
      const nextState = await state();
      const issues = [{ id: 1, targetStage: 'screening', text: '保留意见', resolved: false }];
      nextState.shots.find(s => s.uid === 'image').deferredIssues = issues;
      assert.equal((await post('state', { nextState, baseRev: nextState._rev })).status(), 200);
      for (const includeFeedback of [false, true]) {
        const result = await post('reviews/advance-stage', {
          episode: 'EP401', from: 'draft', onlyApproved: true, includeFeedback, baseRev: (await state())._rev
        });
        assert.equal(result.status(), 200);
        assert.equal((await result.json()).changed, Number(includeFeedback));
        assert.deepEqual(persisted('image').deferredIssues, issues);
      }
      assert.equal(persisted('image').stages.screening.video.status, 'pending');
      await page.close();
      continue;
    }
    if (id === 'lead' || id === 'admin') {
      assert(await page.isVisible('#shotContextMenu'));
      if (id === 'lead') {
        assert.equal((await post('reviews/image-status', approval)).status(), 200);
        assert.equal((await state()).shots[0].stages.draft.image.status, 'approved');
        await observers.image.waitForFunction(() => notices.some(n => n.shotUid === 'image'));
        await observers.video.waitForFunction(() => db.shots[0].stages.draft.image.status === 'approved');
        assert.deepEqual(await observers.video.evaluate(() => notices.filter(n => n.shotUid === 'image')), []);
        assert.deepEqual(await observers.image.evaluate(() => {
          const notice = notices.find(n => n.shotUid === 'image');
          clickNotice({ ...notice, openTodo: true });
          if (!document.querySelector('#todoFloatBody').offsetHeight) throw Error('Tray did not open todos');
          closeTodoWin();
          clickNotice(notice);
          return [notice.recipientId, selectedTask.shotId, selectedTask.stageKey, selectedTask.trackKey];
        }), ['image', 'image', 'draft', 'image']);
        await Promise.all(Object.values(observers).map(observer => observer.close()));
      } else {
        await page.locator('#btnViewManage').dispatchEvent('click');
        const row = name => page.locator(`#memberListWrap tr:has(input[value="${name}"])`);
        const self = row('admin');
        const member = row('image');
        const change = async action => {
          const response = page.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
          await action();
          assert.equal((await response).status(), 200);
          await page.waitForFunction(() => !writeQueue);
        };
        const checked = row => row.locator('[data-perm]:checked').evaluateAll(inputs => inputs.map(i => i.dataset.perm));
        assert.equal(await self.locator('select').inputValue(), '管理员');
        await self.locator('[data-perm="manage"]').click();
        assert(await self.locator('[data-perm="manage"]').isChecked());
        const unsafe = await state();
        unsafe.users.find(u => u.id === 'u_admin').perms = { imgReview: true };
        assert.equal((await post('state', { nextState: unsafe, baseRev: unsafe._rev })).status(), 403);

        for (const [label, keys] of [
          ['氛围帧组长', ['imgMake', 'imgReview']],
          ['视频组长 / 混制组长', ['vidMake', 'vidReview']],
          ['视频/特效组员', ['vidMake']],
          ['氛围帧组员', ['imgMake']]
        ]) {
          await change(() => member.locator('select').selectOption({ label }));
          assert.deepEqual(await checked(member), keys);
          const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'reelsync.json'))).users.find(u => u.id === 'image').perms;
          assert.deepEqual(Object.keys(persisted).filter(k => persisted[k]), keys);
          assert.equal(await member.locator('select').inputValue(), label);
        }
        await change(() => member.locator('[data-perm="vidMake"]').check());
        assert.equal(await member.locator('select').inputValue(), '自定义');
        await change(() => member.locator('[data-perm="vidMake"]').uncheck());
        assert.equal(await member.locator('select').inputValue(), '氛围帧组员');
        await change(() => self.locator('[data-perm="vidReview"]').uncheck());
        assert.deepEqual(await checked(self), ['imgMake', 'imgReview', 'vidMake', 'manage']);
        assert.equal(await self.locator('select').inputValue(), '自定义');
        assert.equal((await state()).users.find(u => u.id === 'u_admin').perms.vidReview, false);
        await change(() => self.locator('[data-perm="vidReview"]').check());
        assert.equal(await self.locator('select').inputValue(), '管理员');
        assert.equal((await state()).users.find(u => u.id === 'u_admin').perms.all, true);
        const name = page.locator('input[value="vfx"][onchange*="editUserField"]');
        await name.fill('vfx-renamed');
        const save = page.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
        await name.blur();
        assert.equal((await save).status(), 200);
        const saved = await state();
        assert.equal(saved.users.find(u => u.id === 'vfx').name, 'vfx-renamed');
        const shot = saved.shots.find(s => s.uid === 'vfx');
        assert.equal(shot.vfx.draft.status, 'pending');
        for (const field of ['imgAssignee', 'vidAssignee', 'vfxAssignee']) {
          assert.equal(shot[field], 'vfx-renamed');
        }
        saved.users.find(u => u.id === 'vfx').name = 'another-name';
        shot.vidAssignee = 'video';
        const rejected = await post('state', { nextState: saved, baseRev: saved._rev });
        assert.equal(rejected.status(), 400);
        assert.equal((await rejected.json()).error, '请先完成特效审核，再分配混制制作人');
        const before = await state();
        before.shots[0].id = 'renamed';
        assert.equal((await post('state', { nextState: before, baseRev: before._rev })).status(), 200);
        assert.equal((await state()).shots[0].id, 'renamed');
        await change(() => member.locator('[data-perm="manage"]').check());
        const manager = await browser.newContext();
        try {
          const login = await manager.request.post(url + '/api/login', { data: users[0] });
          assert.equal(login.status(), 200);
          const managed = await (await manager.request.get(url + '/api/state')).json();
          assert.equal(managed.config.commentImageRoot, path.join(dir, 'new-comments'));
          managed.config.historyRoot = path.join(dir, 'managed-history');
          const updated = await manager.request.post(url + '/api/state', {
            data: { nextState: managed, baseRev: managed._rev }
          });
          assert.equal(updated.status(), 200);
          const verified = await (await manager.request.get(url + '/api/state')).json();
          assert.equal(verified.config.historyRoot, managed.config.historyRoot);
          const forged = await state();
          const account = forged.users.find(u => u.id === 'image');
          account.canRestoreAll = true;
          account.perms.all = true;
          const escalation = await manager.request.post(url + '/api/state', {
            data: { nextState: forged, baseRev: forged._rev }
          });
          assert.equal(escalation.status(), 403);
        } finally {
          await manager.close();
        }
        await change(() => member.locator('select').selectOption({ label: '管理员' }));
        assert.deepEqual(await checked(member), ['all', 'imgMake', 'imgReview', 'vidMake', 'vidReview', 'manage']);
        await change(() => self.locator('select').selectOption({ label: '氛围帧组员' }));
        const demoted = (await state()).users.find(u => u.id === 'u_admin');
        assert.equal(demoted.perms.manage, false);
        checkLimited(await page.evaluate(() => db));
        assert(await page.isHidden('#sharedDirCard'));
        assert.equal(await page.inputValue('#cfgImageRoot'), '');
        assert.equal(demoted.perms.imgMake, true);
        assert.equal(demoted.canRestoreAll, undefined);
      }
      await page.close();
      continue;
    }
    assert.equal(await page.isVisible('#shotContextMenu'), false);
    assert.equal(await page.isVisible('#makerPickerMenu'), false);
    for (const mutate of [
      s => s.shots.pop(), s => s.shots[0].id = 'rename', s => s.shots[0].hasVfx = true,
      s => s.shots[0].note = 'edit', s => s.shots[0].imgAssignee = 'other',
      s => s.shots[0].stages.draft.image.status = 'approved', s => s.users[0].perms.all = true
    ]) {
      const nextState = structuredClone(before);
      mutate(nextState);
      assert.equal((await post('state', { baseRev, nextState })).status(), 403);
    }
    for (const route of ['reviews/image-status', 'reviews/video-status', 'reviews/vfx-approve',
      'reviews/advance-stage', 'reviews/start-screening', 'reviews/comment', 'comment-image',
      'episodes/archive', 'ly/sync', 'paths/scan-episodes']) {
      assert.equal((await post(route, approval)).status(), 403, route);
    }
    for (const track of ['image', 'video', 'vfx']) {
      const target = { uid: track, stage: 'draft' };
      for (const clearReview of [false, true]) {
        assert.equal((await post('reviews/' + track + '-status', { baseRev, targets: [target], status: 'todo', clearReview })).status(), 403);
      }
      assert.equal((await post('reviews/comment', { ...target, baseRev, track, id: 'entry', comment: '', images: [] })).status(), 403);
    }
    const image = id === 'image';
    const wrong = image ? 'video' : 'image';
    const upload = (shotId, trackKey, extra = {}) => page.request.post(url + '/api/upload', {
      multipart: { shotId, trackKey, stageKey: 'draft', nextVersion: '1', ...extra,
        files: { name: trackKey === 'image' ? 'x.png' : 'x.mp4', mimeType: 'application/octet-stream', buffer: Buffer.from(id) } }
    });
    assert.equal((await upload(id, wrong)).status(), 403);
    assert.equal((await upload(id, id, { stageKey: 'screening' })).status(), 403);
    if (id === 'vfx') assert.equal((await upload(id, 'video')).status(), 403);
    assert.equal((await upload(wrong, id)).status(), 403);
    assert.equal((await upload(id, id, { status: 'approved' })).status(), 403);
    assert.equal((await upload(id, id, { nextVersion: '9' })).status(), 409);
    assert.deepEqual(await state(), before);
    const open = track => page.evaluate(([id, track]) => openTaskDrawer(id, 'draft', track), [id, track]);
    await open(wrong);
    assert.equal(await page.locator('#fileInput').count(), 0);
    await open(id);
    if (image) assert.equal(await page.locator('#dwHistoryDetails').evaluate(el => el.open), false);
    assert.equal(await page.locator('#btnApprove').count(), 0);
    assert.equal(await page.isVisible('#btnMarkLyFrame'), false);
    const file = { name: image ? 'test.png' : 'test.mp4', mimeType: image ? 'image/png' : 'video/mp4', buffer: Buffer.from(id) };
    await page.setInputFiles('#fileInput', image ? [file, { ...file, name: 'second.png' }] : file);
    await page.fill('#dwSubmitNote', '送审');
    const response = page.waitForResponse(r => r.url() === url + '/api/upload');
    await page.click('#btnDoSubmit');
    assert.equal((await response).status(), 200);
    checkLimited(await (await response).json());
    if (id === 'image') {
      assert.equal((await post('precheck', { uid: id, status: 'reset', baseRev: (await state())._rev })).status(), 403);
    }
    await page.waitForSelector('#btnDoSubmit', { state: 'detached' });
    assert.equal(await page.isVisible('#btnDeleteCurFile'), false);
    assert.equal(await page.locator('#btnApprove').count(), 0);
    assert.equal((await upload(id, id)).status(), 403);
    const shot = (await state()).shots.find(s => s.id === id);
    const target = id === 'vfx' ? shot.vfx.draft : shot.stages.draft[id];
    assert.equal(target.status, id === 'video' ? 'pending_1080' : 'pending');
    assert.equal(target.history.at(-1).authorId, user.id);
    assert.equal(target.latestComment, '送审');
    assert.equal(target.pendingUploadVersion, 1);
    assert.equal(target.files.length, image ? 2 : 1);
    assert.equal(await page.locator('[data-edit-review], #btnResetReview, #btnClearReview').count(), 0);
    for (const file of [target.files[0], target.versions[0].files[0]]) {
      checkLimited(file);
      for (const suffix of ['', '&download=1']) {
        const media = await page.request.get(url + file.url + suffix);
        assert.equal(media.status(), 200);
        assert.equal(await media.text(), id);
      }
    }
    if (id === 'image' || id === 'video') {
      await page.evaluate(() => { closeDrawer(); notices.length = 0; });
      observers[id] = page;
    } else await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('permissions passed');
}
// Each recovery path needs a fresh server with no restoration marker.
if (!recovery) {
  for (const mode of ['all', 'imgMake', 'preset', 'fallback']) {
    require('node:child_process').execFileSync(process.execPath, [__filename, mode], { stdio: 'inherit' });
  }
}
chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] })
  .then(browser => test(browser).finally(() => browser.close()))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit();
  });
