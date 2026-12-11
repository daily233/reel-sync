(function () {
  const statuses = Object.freeze({
    locked: { label: '待前置通过', cls: 'b-muted' },
    todo: { label: '待制作', cls: 'b-blue', queue: 'production' },
    pending: { label: '待审核', cls: 'b-amber', queue: 'review' },
    rework: { label: '返修中', cls: 'b-red', queue: 'production' },
    wait_confirm: { label: '待确认', cls: 'b-cyan', queue: 'review' },
    director_review: { label: '导审中', cls: 'b-purple', queue: 'review' },
    upscale_1080: { label: '升1080', cls: 'b-cyan', queue: 'production' },
    pending_1080: { label: '1080待审核', cls: 'b-amber', queue: 'review' },
    approved: { label: '已完成', cls: 'b-green' }
  });

  const aliases = new Map(Object.entries({
    待前置通过: 'locked',
    待制作: 'todo',
    待审: 'pending',
    待审核: 'pending',
    返修: 'rework',
    返修中: 'rework',
    审片修改: 'rework',
    导审修改中: 'rework',
    待确认: 'wait_confirm',
    导审: 'director_review',
    导审中: 'director_review',
    升1080: 'upscale_1080',
    '1080待审': 'pending_1080',
    '1080待审核': 'pending_1080',
    已通过: 'approved',
    已完成: 'approved'
  }));

  function statusCode(value) {
    return typeof value === 'string' ? (aliases.get(value.trim()) || value.trim()) : value;
  }

  function getStatusMeta(value) {
    const key = statusCode(value);
    return Object.hasOwn(statuses, key) ? statuses[key] : statuses.locked;
  }

  function normalizeShotStatuses(shots) {
    for (const shot of shots) {
      for (const stage of ['draft', 'screening', 'director']) {
        for (const cell of [shot?.stages?.[stage]?.image, shot?.stages?.[stage]?.video, shot?.vfx?.[stage]]) {
          if (cell && typeof cell.status === 'string') cell.status = statusCode(cell.status);
        }
      }
    }
  }

  function historyStatusText(entry) {
    if (entry.fromStatus && entry.toStatus) {
      return `${getStatusMeta(entry.fromStatus).label} → ${getStatusMeta(entry.toStatus).label}`;
    }
    return '';
  }

  function historyActionLabel(action) {
    return aliases.has(action) ? getStatusMeta(action).label : action;
  }

  const api = { statuses, statusCode, getStatusMeta, normalizeShotStatuses, historyStatusText, historyActionLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ReelStatus = api;
})();
