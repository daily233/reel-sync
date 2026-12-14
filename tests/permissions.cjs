// Run node tests/permissions.cjs with playwright-core and Chromium installed.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'reelsync-permissions-'));
process.env.REELSYNC_DATA_DIR = dir;
process.env.PORT = '0';

const users = ['image', 'video', 'vfx', 'lead', 'admin'].map((name, i) => ({
  id: name === 'admin' ? 'u_admin' : name, name, phone: String(13800000000 + i),
  password: 'test-only', status: 'approved',
  perms: [{ imgMake: true }, { vidMake: true }, { vidMake: true }, { imgReview: true }, { all: true }][i]
}));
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
fs.writeFileSync(path.join(dir, 'reelsync.json'), JSON.stringify({
  users, shots, config: { episode: 'EP401', episodes: ['EP401'], imageRoot: path.join(dir, 'images'),
    videoRoot: path.join(dir, 'videos'), historyRoot: path.join(dir, 'history'), lyRoot: dir }
}));

async function test(browser) {
  const url = 'http://127.0.0.1:' + await require('../server').startServer();
  const state = async () => (await fetch(url + '/api/state')).json();
  const errors = [];
  for (const user of users) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.fill('#loginPhone', user.phone);
    await page.fill('#loginPassword', user.password);
    await page.click('#btnConfirmLogin');
    const id = user.name;
    const post = (route, data) => page.request.post(url + '/api/' + route, { data });
    const before = await state();
    const baseRev = before._rev;
    const approval = { baseRev, targets: [{ uid: 'image', stage: 'draft' }], status: 'approved' };
    await page.waitForSelector('#masterTableBody td[data-col="id"]');
    await page.locator('#masterTableBody td[data-col="id"]').first().click({ button: 'right' });
    if (id === 'lead' || id === 'admin') {
      assert(await page.isVisible('#shotContextMenu'));
      if (id === 'lead') {
        assert.equal((await post('reviews/image-status', approval)).status(), 200);
        assert.equal((await state()).shots[0].stages.draft.image.status, 'approved');
      } else {
        before.shots[0].id = 'renamed';
        assert.equal((await post('state', { nextState: before, baseRev })).status(), 200);
        assert.equal((await state()).shots[0].id, 'renamed');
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
    assert.equal(await page.locator('#btnApprove').count(), 0);
    assert.equal(await page.isVisible('#btnMarkLyFrame'), false);
    const file = { name: image ? 'test.png' : 'test.mp4', mimeType: image ? 'image/png' : 'video/mp4', buffer: Buffer.from(id) };
    await page.setInputFiles('#fileInput', image ? [file, { ...file, name: 'second.png' }] : file);
    await page.fill('#dwSubmitNote', '送审');
    const response = page.waitForResponse(r => r.url() === url + '/api/upload');
    await page.click('#btnDoSubmit');
    assert.equal((await response).status(), 200);
    await page.waitForSelector('#btnDoSubmit', { state: 'detached' });
    assert.equal(await page.isVisible('#btnDeleteCurFile'), false);
    assert.equal(await page.locator('#btnApprove').count(), 0);
    assert.equal((await upload(id, id)).status(), 403);
    const shot = (await state()).shots.find(s => s.id === id);
    const target = id === 'vfx' ? shot.vfx.draft : shot.stages.draft[id];
    assert.equal(target.status, id === 'video' ? 'pending_1080' : 'pending');
    assert.equal(target.history[0].authorId, user.id);
    assert.equal(target.latestComment, '送审');
    assert.equal(target.pendingUploadVersion, 1);
    assert.equal(target.files.length, image ? 2 : 1);
    assert.equal(await page.locator('[data-edit-review]').count(), 0);
    for (const file of [target.files[0], target.versions[0].files[0]]) {
      assert.equal(fs.readFileSync(file.diskPath, 'utf8'), id);
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('permissions passed');
}
chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] })
  .then(browser => test(browser).finally(() => browser.close()))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit();
  });
