// Block, report, retry, push, room notice, unread rooms, polls and up to 3 images.
const MAX_IMAGES = 3;
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' };
const BLOCK_KEY = 'roomchat:blocked:v1';
const SEEN_KEY = 'roomchat:seen:v1';
const REASONS = { spam: '도배·광고', harassment: '괴롭힘', inappropriate: '부적절한 내용', scam: '사기', other: '기타' };

const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}
const button = (text, onclick, className = 'secondary-button') => el('button', { type: 'button', textContent: text, onclick, className });

function sheet(title, ...children) {
  const dialog = el('dialog', { className: 'modal rcx-dialog' });
  const card = el('div', { className: 'modal-card' }, el('h2', { textContent: title }), ...children, button('닫기', () => dialog.close()));
  dialog.append(card);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function initFeatures(ctx) {
  const { supabase, state, showToast, errorText } = ctx;
  const list = document.querySelector('#message-list');
  const form = document.querySelector('#message-form');
  const guestArgs = () => ({ p_guest: state.user ? null : ctx.guestSessionId, p_token: state.user ? null : ctx.guestToken });
  const guard = async (work) => { try { await work(); } catch (error) { showToast(errorText(error)); } };
  const unwrap = ({ data, error }) => { if (error) throw error; return data; };

  // ---- Block ----
  let blocked = read(BLOCK_KEY, {}); // { 'u:<id>' | 'g:<id>': nickname }
  const authorKey = (m) => (m.user_id ? `u:${m.user_id}` : m.guest_session_id ? `g:${m.guest_session_id}` : '');
  async function syncBlocks() {
    if (!state.user) return;
    const { data } = await supabase.from('roomchat_blocks').select('blocked');
    let added = false;
    for (const row of data || []) if (!blocked[`u:${row.blocked}`]) { blocked[`u:${row.blocked}`] = '차단한 사용자'; added = true; }
    if (added) { write(BLOCK_KEY, blocked); decorateAll(); }
  }
  async function setBlocked(key, name, on) {
    if (on) blocked[key] = name; else delete blocked[key];
    write(BLOCK_KEY, blocked);
    if (state.user && key.startsWith('u:')) {
      const id = key.slice(2);
      const query = on ? supabase.from('roomchat_blocks').upsert({ blocker: state.user.id, blocked: id }, { ignoreDuplicates: true })
        : supabase.from('roomchat_blocks').delete().eq('blocked', id);
      unwrap(await query);
    }
    decorateAll();
  }
  function showBlockList() {
    const entries = Object.entries(blocked);
    const rows = entries.map(([key, name]) => {
      const row = el('div', { className: 'rcx-row' }, el('span', { textContent: name }));
      row.append(button('차단 해제', () => guard(async () => { await setBlocked(key, name, false); row.remove(); })));
      return row;
    });
    sheet('차단 목록', ...(rows.length ? rows : [el('p', { textContent: '차단한 사용자가 없어요.' })]));
  }

  // ---- Report ----
  function reportDialog(message) {
    if (!state.nickname) return showToast('먼저 닉네임을 정해 주세요.');
    const dialog = sheet('메시지 신고', ...Object.entries(REASONS).map(([reason, label]) => button(label, () => guard(async () => {
      unwrap(await supabase.rpc('roomchat_report_message', { p_message_id: message.id, p_reason: reason, ...guestArgs() }));
      dialog.close();
      showToast('신고를 접수했어요.');
    }))));
  }
  async function showReports() {
    const rows = unwrap(await supabase.rpc('roomchat_admin_list_reports')) || [];
    const nodes = rows.map((r) => {
      const node = el('div', { className: 'rcx-report' },
        el('strong', { textContent: `${r.kind === 'dm' ? 'DM' : '채팅'} · ${REASONS[r.reason] || r.reason} · ${r.nickname || '알 수 없음'}` }),
        el('p', { textContent: r.content }));
      const resolve = (status) => () => guard(async () => {
        unwrap(await supabase.rpc('roomchat_admin_resolve_report', { p_kind: r.kind, p_id: r.id, p_status: status }));
        node.remove();
      });
      node.append(el('div', { className: 'rcx-row' }, button('처리 완료', resolve('resolved')), button('기각', resolve('dismissed'))));
      return node;
    });
    sheet('신고 검토', ...(nodes.length ? nodes : [el('p', { textContent: '처리할 신고가 없어요.' })]));
  }

  // ---- Polls ----
  const polls = new Map();
  function paintPoll(row, poll) {
    row.querySelector('.rcx-poll')?.remove();
    const total = poll.counts.reduce((a, b) => a + b, 0);
    const box = el('div', { className: 'rcx-poll' }, ...poll.options.map((option, i) => {
      const choice = button(`${option} · ${poll.counts[i]}표`, () => guard(async () => {
        if (!state.nickname) throw new Error('먼저 닉네임을 정해 주세요.');
        unwrap(await supabase.rpc('roomchat_vote_poll', { p_message_id: poll.message_id, p_choice: i + 1, ...guestArgs() }));
        await loadPolls();
      }), 'rcx-option');
      choice.style.setProperty('--share', `${total ? (poll.counts[i] / total) * 100 : 0}%`);
      return choice;
    }));
    row.querySelector('.message-body')?.append(box);
  }
  async function loadPolls() {
    const roomId = state.room?.id;
    if (!roomId) return;
    const { data } = await supabase.from('roomchat_polls').select('*').eq('room_id', roomId);
    if (roomId !== state.room?.id) return;
    polls.clear();
    for (const poll of data || []) polls.set(String(poll.message_id), poll);
    for (const row of list.querySelectorAll('[data-message-id]')) {
      const poll = polls.get(row.dataset.messageId);
      if (poll) paintPoll(row, poll);
    }
  }
  function pollDialog() {
    if (!state.nickname || !state.room) return showToast('닉네임과 채널을 먼저 선택해 주세요.');
    const question = el('input', { className: 'text-field', placeholder: '질문', maxLength: 200 });
    const options = [1, 2, 3, 4].map((n) => el('input', { className: 'text-field', placeholder: `선택지 ${n}${n > 2 ? ' (선택)' : ''}`, maxLength: 60 }));
    let posting = false;
    const dialog = sheet('투표 만들기', question, ...options, button('올리기', () => guard(async () => {
      if (posting) return;
      posting = true;
      try {
      const data = unwrap(await supabase.rpc('roomchat_create_poll', {
        p_room_id: state.room.id, p_question: question.value, p_options: options.map((o) => o.value), ...guestArgs(),
      }));
      dialog.close();
      ctx.addMessage(Array.isArray(data) ? data[0] : data);
      await loadPolls();
      } finally { posting = false; }
    }), 'primary-button'));
  }

  // ---- Decorate each rendered message ----
  function decorate(row) {
    const message = state.messages.find((m) => String(m.id) === row.dataset.messageId);
    if (!message) return;
    const key = authorKey(message);
    const mine = ctx.isOwnMessage(message);
    row.hidden = !mine && Boolean(blocked[key]);
    const body = row.querySelector('.message-body');
    for (const path of message.extra_image_paths || []) {
      if (!body || row.querySelector(`[data-extra="${CSS.escape(path)}"]`)) continue;
      const url = supabase.storage.from('chat-images').getPublicUrl(path).data.publicUrl;
      const link = el('a', { className: 'message-image-link', href: url, target: '_blank', rel: 'noopener noreferrer' },
        el('img', { className: 'message-image', src: url, alt: '채팅방에서 공유한 이미지', loading: 'lazy' }));
      link.dataset.extra = path;
      body.append(link);
    }
    if (!mine && !row.querySelector('.rcx-report-button')) {
      row.append(button('신고', () => reportDialog(message), 'admin-action rcx-report-button'));
      if (key) row.append(button('차단', () => guard(async () => {
        if (!window.confirm(`${message.nickname}님의 메시지와 DM을 차단할까요?`)) return;
        await setBlocked(key, message.nickname, true);
        showToast('차단했어요. 차단 목록에서 해제할 수 있어요.');
      }), 'admin-action rcx-block-button'));
    }
    const poll = polls.get(row.dataset.messageId);
    if (poll && !row.querySelector('.rcx-poll')) paintPoll(row, poll);
  }
  const decorateAll = () => list.querySelectorAll('[data-message-id]').forEach(decorate);
  new MutationObserver((records) => {
    let needsPoll = false;
    for (const record of records) for (const node of record.addedNodes) {
      if (!node.dataset?.messageId) continue;
      decorate(node);
      const message = state.messages.find((m) => String(m.id) === node.dataset.messageId);
      if (message?.content?.startsWith('📊 ') && !polls.has(node.dataset.messageId)) needsPoll = true;
    }
    if (needsPoll) window.setTimeout(loadPolls, 300);
  }).observe(list, { childList: true });

  // ---- Up to 3 images ----
  let extras = [];
  const extraList = el('div', { className: 'rcx-extras', hidden: true });
  document.querySelector('#attachment-preview').after(extraList);
  function paintExtras() {
    extraList.hidden = !extras.length;
    extraList.replaceChildren(...extras.map((file, i) => button(`${file.name || '사진'} ×`, () => { extras.splice(i, 1); paintExtras(); }, 'rcx-chip')));
  }
  // Picker, paste and drop all add to what is already attached.
  function addImages(files) {
    const images = [...files].filter((f) => IMAGE_TYPES[f.type]);
    const usable = images.filter((f) => f.size <= 8 * 1024 * 1024);
    if (usable.length < images.length) showToast('이미지는 8MB 이하만 보낼 수 있어요.');
    if (!usable.length) return;
    if (!state.attachment || state.attachmentKind !== 'image') { extras = []; ctx.chooseAttachment(usable.shift(), 'image'); }
    if (extras.length + usable.length > MAX_IMAGES - 1) showToast(`이미지는 최대 ${MAX_IMAGES}장까지 보낼 수 있어요.`);
    extras = extras.concat(usable).slice(0, MAX_IMAGES - 1);
    paintExtras();
  }
  async function attachExtras(message) {
    const files = extras;
    if (!files.length || !message?.id) return;
    const paths = [];
    for (const file of files) {
      const path = `${message.room_id}/${crypto.randomUUID()}.${IMAGE_TYPES[file.type]}`;
      unwrap(await supabase.storage.from('chat-images').upload(path, file, { contentType: file.type, upsert: false }));
      paths.push(path);
    }
    const data = unwrap(await supabase.rpc('roomchat_attach_images', { p_message_id: message.id, p_paths: paths, ...guestArgs() }));
    ctx.updateMessage(Array.isArray(data) ? data[0] : data);
  }

  // ---- Retry ----
  const retry = el('div', { className: 'rcx-retry', hidden: true }, el('span', { textContent: '전송에 실패했어요.' }),
    button('다시 보내기', () => { retry.hidden = true; form.requestSubmit(); }));
  form.before(retry);

  // ---- Room notice ----
  const notice = el('div', { className: 'rcx-notice', hidden: true });
  list.before(notice);
  async function loadNotice(room) {
    const { data } = await supabase.from('rooms').select('notice').eq('id', room.id).maybeSingle();
    if (room.id !== state.room?.id) return;
    const manage = ctx.canManageRoom(room);
    notice.hidden = !data?.notice && !manage;
    notice.replaceChildren(el('span', { textContent: data?.notice ? `📌 ${data.notice}` : '방 공지가 없어요.' }));
    if (manage) notice.append(button('공지 편집', () => guard(async () => {
      const next = window.prompt('방 공지 (최대 300자, 비우면 삭제)', data?.notice || '');
      if (next === null) return;
      unwrap(await supabase.rpc('roomchat_set_room_notice', { p_room_id: room.id, p_notice: next.slice(0, 300), p_owner_token: ctx.roomOwnerToken(room.id) }));
      await loadNotice(room);
    })));
  }

  // ---- Unread rooms ----
  const seen = read(SEEN_KEY, {});
  let latest = {};
  function paintUnread() {
    const current = state.room?.id;
    if (current && latest[current]) { seen[current] = latest[current]; write(SEEN_KEY, seen); }
    for (const node of document.querySelectorAll('#room-list [data-room-id], #mobile-room-list [data-room-id]')) {
      const id = node.dataset.roomId;
      node.classList.toggle('rcx-unread', id !== current && latest[id] > (seen[id] || 0));
    }
  }
  async function loadLatest() {
    const { data } = await supabase.rpc('roomchat_room_latest');
    for (const row of data || []) {
      latest[row.room_id] = Number(row.last_id);
      if (!(row.room_id in seen)) seen[row.room_id] = Number(row.last_id); // first visit: nothing is "new"
    }
    write(SEEN_KEY, seen);
    paintUnread();
  }
  supabase.channel('rcx:unread').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, ({ new: m }) => {
    latest[m.room_id] = Number(m.id);
    paintUnread();
  }).subscribe();
  supabase.channel('rcx:polls').on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'roomchat_polls' }, ({ new: poll }) => {
    const id = String(poll.message_id);
    if (poll.room_id !== state.room?.id) return;
    polls.set(id, poll);
    const row = list.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
    if (row) paintPoll(row, poll);
  }).subscribe();

  // ---- Push ----
  async function togglePush() {
    if (!state.user) throw new Error('푸시 알림은 계정으로 로그인해야 쓸 수 있어요.');
    if (!('PushManager' in window)) throw new Error('이 브라우저는 푸시를 지원하지 않아요. iPhone은 홈 화면에 추가한 뒤 켜 주세요.');
    const registration = await navigator.serviceWorker.ready;
    const current = await registration.pushManager.getSubscription();
    if (current) {
      unwrap(await supabase.rpc('roomchat_delete_push', { p_endpoint: current.endpoint }));
      await current.unsubscribe();
      return showToast('푸시 알림을 껐어요.');
    }
    if (await Notification.requestPermission() !== 'granted') throw new Error('알림 권한이 필요해요.');
    const key = unwrap(await supabase.rpc('roomchat_push_key'));
    if (!key) throw new Error('푸시 서버가 아직 준비되지 않았어요.');
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const { endpoint, keys } = subscription.toJSON();
    unwrap(await supabase.rpc('roomchat_save_push', { p_endpoint: endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth }));
    showToast('푸시 알림을 켰어요. DM과 멘션을 알려드릴게요.');
  }

  // ---- Toolbar ----
  const reports = button('신고 검토', () => guard(showReports), 'header-tool');
  reports.hidden = true;
  document.querySelector('.message-tools').append(
    button('📊 투표', pollDialog, 'header-tool'),
    button('차단 목록', showBlockList, 'header-tool'),
    button('푸시 알림', () => guard(togglePush), 'header-tool'),
    reports,
  );
  window.setInterval(() => { reports.hidden = !state.isAdmin; }, 2000);

  let syncedUser = null;
  return {
    addImages,
    clearExtras() { extras = []; paintExtras(); },
    attachExtras,
    sendFailed() { retry.hidden = false; },
    sendSucceeded() { retry.hidden = true; },
    paintUnread,
    async roomChanged(room) {
      retry.hidden = true;
      polls.clear();
      if (state.user?.id !== syncedUser) { syncedUser = state.user?.id || null; await syncBlocks(); }
      await Promise.all([loadNotice(room), loadPolls(), loadLatest()]);
      decorateAll();
    },
  };
}
