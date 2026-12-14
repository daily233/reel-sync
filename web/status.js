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
    通过: 'approved',
    已通过: 'approved',
    已完成: 'approved'
  }));

  function statusCode(value) {
    return typeof value === 'string' ? (aliases.get(value.trim()) || value.trim()) : value;
  }

  function getStatusMeta(value, stage) {
    const key = statusCode(value);
    const meta = Object.hasOwn(statuses, key) ? statuses[key] : statuses.locked;
    return key === 'director_review' && (stage === 'screening' || stage === 'director')
      ? { ...meta, label: '待复核' } : meta;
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

  function reviewRecordComment(entry) {
    return entry.comment === historyStatusText(entry) ? '' : (entry.comment || '');
  }

  function isReviewOpinion(entry) {
    const action = entry.action || '';
    if (/^(提交|联动)/.test(action)) return false;
    const comment = reviewRecordComment(entry).trim();
    return Boolean(entry.images?.length || (comment && comment !== '通过' && comment !== '无需返修'));
  }

  function historyActionLabel(action, stage) {
    return aliases.has(action) ? getStatusMeta(action, stage).label : action;
  }

  function newReviewId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function syncStageReviews(previous, shot, actor, time, authorId) {
    for (const key of ['screening', 'director']) {
      const before = previous.stages?.[key];
      const stage = shot.stages?.[key];
      if (!before?.image || !before.video || !stage?.image || !stage.video) continue;
      const { image, video } = stage;
      const imageHistory = image.history || [];
      const newImageRework = image.status === 'rework' && (before.image.status !== 'rework'
        || (imageHistory.length > (before.image.history?.length || 0) && imageHistory.at(-1)?.toStatus === 'rework'));
      if (newImageRework && !(video.directApproval && video.status === 'approved')) {
        const linkedRework = video.status === 'rework'
          && (video.history?.length || 0) > (before.video.history?.length || 0)
          && video.history.at(-1)?.action === '联动返修';
        if (linkedRework) continue;
        const comment = '氛围帧有返修';
        video.latestComment = [...new Set([comment, ...(video.latestComment || '').split('\n').filter(Boolean)])].join('\n');
        (video.history ??= []).push({
          id: newReviewId(), authorId: authorId ?? null, time, recordedAt: Date.now(), user: actor || '系统', action: '联动返修', comment,
          fromStatus: video.status, toStatus: 'rework', version: video.version
        });
        video.status = 'rework';
        delete video.pendingUploadVersion;
      } else if (video.status === 'approved' && before.video.status !== 'approved' && image.status !== 'approved') {
        const comment = '视频通过，氛围帧同步通过';
        (image.history ??= []).push({
          id: newReviewId(), authorId: authorId ?? null, time, recordedAt: Date.now(), user: actor || '系统', action: '联动通过', comment,
          fromStatus: image.status, toStatus: 'approved', version: image.version
        });
        image.status = 'approved';
        delete image.pendingUploadVersion;
        image.directApproval = true;
        image.escalatedFromVideo = false;
        image.latestComment = comment;
      }
    }
  }

  const reviewStages = [
    { key: 'draft', label: '初稿' },
    { key: 'screening', label: '审片' },
    { key: 'director', label: '导审' },
    { key: 'done', label: '出片' }
  ];

  function defaultReworkComment(stage) {
    return (reviewStages.find(item => item.key === stage)?.label || '当前环节') + '返修';
  }

  function isReviewStageApproved(shot, stage) {
    const cells = shot.stages?.[stage];
    return cells?.video?.status === 'approved';
  }

  function getActiveVfxStage(shot) {
    if (!shot?.hasVfx) return 'done';
    return shot.vfx?.draft?.status === 'approved' ? 'done' : 'draft';
  }

  function hasStoredReviewStage(shot, stage) {
    if (stage === 'done') return shot?.finalized === true;
    const cells = shot?.stages?.[stage];
    return Boolean(cells?.image && cells.video
      && (stage === 'draft' || cells.image.status !== 'locked' || cells.video.status !== 'locked'));
  }

  function hasReviewStageStarted(shot, stage) {
    const index = reviewStages.findIndex(item => item.key === stage);
    return index >= 0 && hasStoredReviewStage(shot, stage)
      && reviewStages.slice(0, index).every(({ key }) =>
        hasStoredReviewStage(shot, key)
        && (isReviewStageApproved(shot, key)
          || (key === 'draft' && shot.screeningForced === true)
          || (key === 'screening' && shot.directorForced === true)
          || (key === 'director' && stage === 'done' && shot.finalized === true)));
  }

  function prepareReviewStage(shot, from, to, setPending) {
    for (const track of ['image', 'video']) {
      const cell = shot.stages[to][track];
      cell.files = (shot.stages[from][track].files || []).map(file => ({ ...file, strokes: [] }));
      cell.latestComment = '';
      cell.latestImages = [];
      setPending(cell);
    }
  }

  const videoReviewStatuses = ['todo', 'pending', 'rework', 'director_review', 'upscale_1080', 'pending_1080', 'approved'];

  function reviewRoleRank(user) {
    return user?.perms?.all ? 2 : user?.perms?.manage ? 1 : 0;
  }

  function canEditReview(actor, author) {
    return Boolean(actor && author && (actor.id === author.id || reviewRoleRank(actor) > reviewRoleRank(author)));
  }

  const trackLabels = { image: '氛围帧', video: '混制', vfx: '特效' };
  function getAssignee(shot, track) {
    const value = track === 'image' ? shot.imgAssignee
      : track === 'vfx' ? (shot.vfxAssignee ?? shot.vidAssignee) : shot.vidAssignee;
    return typeof value === 'string' ? value.trim() : '';
  }

  function assigneeLabel(name) {
    return name || '—';
  }

  function isLeaderOrAdmin(user) {
    const p = user?.perms;
    return Boolean(p?.all || p?.manage || p?.imgReview || p?.vidReview);
  }

  function canSubmitMedia(user, shot, stage, track) {
    if (!user || !shot || user.status === 'pending') return false;
    if (track === 'image' && stage === 'draft' && shot.precheck?.status === 'rework'
        && awaitingPrecheck(shot)) return false;
    if (isLeaderOrAdmin(user)) return true;
    if (!user.name || getAssignee(shot, track) !== user.name) return false;
    if (track === 'vfx') {
      return Boolean(user.perms?.vidMake && stage === 'draft' && getActiveVfxStage(shot) === 'draft'
        && getStatusMeta(shot.vfx?.draft?.status).queue === 'production');
    }
    if (track === 'image') {
      if (!user.perms?.imgMake) return false;
    } else if (track !== 'video' || !user.perms?.vidMake || getActiveVfxStage(shot) !== 'done') {
      return false;
    }
    const index = reviewStages.findIndex(item => item.key === stage);
    return index >= 0 && index < reviewStages.length - 1 && hasReviewStageStarted(shot, stage)
      && !hasReviewStageStarted(shot, reviewStages[index + 1].key)
      && getStatusMeta(shot.stages[stage][track].status).queue === 'production';
  }

  function beforeImageDraft(shot) {
    const cell = shot?.stages?.draft?.image;
    return Boolean(cell && getAssignee(shot, 'image') && cell.status === 'todo'
      && !hasReviewStageStarted(shot, 'screening'));
  }

  function awaitingPrecheck(shot) {
    return beforeImageDraft(shot) && shot.precheck?.status !== 'started';
  }

  function canPrecheck(user, shot, status) {
    const eligible = status === 'reset'
      ? beforeImageDraft(shot) && ['started', 'rework'].includes(shot.precheck?.status)
      : awaitingPrecheck(shot);
    return eligible && user?.status !== 'pending' && Boolean(
      user?.perms?.all || user?.perms?.manage || user?.perms?.imgReview ||
      (user?.perms?.imgMake && user.name === getAssignee(shot, 'image')));
  }

  const api = { reviewRecordComment, isReviewOpinion, awaitingPrecheck, canPrecheck, isLeaderOrAdmin, canSubmitMedia, getAssignee, assigneeLabel, trackLabels, statuses, statusCode, getStatusMeta, normalizeShotStatuses, historyStatusText, historyActionLabel, syncStageReviews, videoReviewStatuses, reviewRoleRank, canEditReview, newReviewId, reviewStages, defaultReworkComment, isReviewStageApproved, getActiveVfxStage, hasStoredReviewStage, hasReviewStageStarted, prepareReviewStage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.ReelStatus = api;
})();
