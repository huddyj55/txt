// txt client
(() => {
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  const state = {
    me: null,
    chats: new Map(),        // id -> chat summary
    messages: new Map(),     // chatId -> [messages]
    hasMore: new Map(),      // chatId -> bool
    friends: { friends: [], incoming: [], outgoing: [] },
    users: new Map(),        // id -> user (for names)
    activeId: null,
    socket: null,
    typingTimers: new Map(),
  };

  // ---------- api ----------
  async function api(url, opts = {}) {
    const res = await fetch(url, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.me) { location.reload(); }
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    return data;
  }

  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add('hidden'), 2800);
  }

  // ---------- avatars & names ----------
  function avatarColor(id) {
    const colors = ['#ff914d', '#ffb37a', '#ff7a26', '#ffa45c', '#f2b48a', '#ff8a3d'];
    return colors[id % colors.length];
  }
  function fillAvatar(node, user) {
    node.textContent = (user.displayName || user.username || '?').trim().slice(0, 1);
    node.style.background = avatarColor(user.id);
    node.classList.remove('group');
  }
  function groupAvatar(node, chat) {
    node.textContent = (chat.name || '#').trim().slice(0, 1) || '#';
    node.style.background = '';
    node.classList.add('group');
  }
  function others(chat) { return chat.members.filter((m) => m.id !== state.me.id); }
  function chatName(chat) {
    if (chat.name) return chat.name;
    const o = others(chat);
    if (o.length === 0) return 'Just you';
    return o.map((m) => m.displayName).join(', ');
  }
  function userName(id) {
    if (state.me && id === state.me.id) return 'You';
    const u = state.users.get(id);
    return u ? u.displayName : 'Someone';
  }
  function rememberUsers(list) { list.forEach((u) => state.users.set(u.id, u)); }

  function timeLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    if (d.toDateString() === today.toDateString())
      return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const diff = (today - d) / 864e5;
    if (diff < 7) return d.toLocaleDateString([], { weekday: 'short' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yest = new Date(Date.now() - 864e5);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === yest.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
  }

  // ---------- auth ----------
  let authMode = 'login';
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    authMode = tab.dataset.mode;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#auth').classList.toggle('signup', authMode === 'signup');
    $('#auth-submit').textContent = authMode === 'signup' ? 'Create account' : 'Log in';
    $('#auth-form').password.autocomplete = authMode === 'signup' ? 'new-password' : 'current-password';
    $('#auth-error').textContent = '';
  }));

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = $('#auth-submit');
    btn.disabled = true;
    $('#auth-error').textContent = '';
    try {
      const body = { username: f.username.value, password: f.password.value };
      if (authMode === 'signup') body.displayName = f.displayName.value;
      const { user } = await api(`/api/${authMode}`, { body });
      f.reset();
      start(user);
    } catch (err) {
      $('#auth-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  function showAuth() {
    $('#app').classList.add('hidden');
    $('#auth').classList.remove('hidden');
  }

  // ---------- start ----------
  async function start(user) {
    state.me = user;
    state.users.set(user.id, user);
    $('#auth').classList.add('hidden');
    $('#app').classList.remove('hidden');
    fillAvatar($('#my-avatar'), user);

    const [{ chats }, friends] = await Promise.all([api('/api/chats'), api('/api/friends')]);
    chats.forEach((c) => { state.chats.set(c.id, c); rememberUsers(c.members); });
    setFriends(friends);
    renderChatList();
    connect();
    const fromHash = Number(location.hash.slice(1));
    if (fromHash && state.chats.has(fromHash) && window.innerWidth > 760) openChat(fromHash);
  }

  function connect() {
    const socket = io({ withCredentials: true });
    state.socket = socket;
    socket.on('connect_error', (err) => { if (err.message === 'unauthorized') location.reload(); });
    socket.on('connect', async () => {
      // Catch up on anything missed while disconnected.
      if (!state.socket.recovered) {
        try {
          const { chats } = await api('/api/chats');
          chats.forEach((c) => { state.chats.set(c.id, c); rememberUsers(c.members); });
          renderChatList();
          if (state.activeId) loadMessages(state.activeId, true);
        } catch { /* ignore */ }
      }
    });
    socket.on('message', onMessage);
    socket.on('chat', (chat) => {
      const old = state.chats.get(chat.id);
      state.chats.set(chat.id, chat);
      rememberUsers(chat.members);
      if (old && chat.id === state.activeId) renderChatHeader();
      renderChatList();
    });
    socket.on('chatRemoved', ({ chatId }) => {
      state.chats.delete(chatId);
      state.messages.delete(chatId);
      if (state.activeId === chatId) closeChat();
      renderChatList();
    });
    socket.on('friends', (f) => { setFriends(f); if (modalKind === 'friends') renderFriendsModal(); });
    socket.on('typing', ({ chatId, userId, name }) => {
      if (chatId !== state.activeId) return;
      const timers = state.typingTimers;
      clearTimeout(timers.get(userId));
      timers.set(userId, setTimeout(() => { timers.delete(userId); renderTyping(); }, 3000));
      state.users.set(userId, { ...(state.users.get(userId) || { id: userId }), displayName: name });
      renderTyping();
    });
  }

  function setFriends(f) {
    state.friends = f;
    rememberUsers([...f.friends, ...f.incoming, ...f.outgoing]);
    const n = f.incoming.length;
    $('#friends-badge').textContent = n;
    $('#friends-badge').classList.toggle('hidden', n === 0);
  }

  // ---------- chat list ----------
  function sortedChats() {
    return [...state.chats.values()].sort((a, b) =>
      (b.lastMessage?.createdAt || b.createdAt) - (a.lastMessage?.createdAt || a.createdAt));
  }

  function renderChatList() {
    const list = $('#chat-list');
    const q = $('#chat-search').value.trim().toLowerCase();
    list.textContent = '';
    const chats = sortedChats().filter((c) => !q || chatName(c).toLowerCase().includes(q));
    $('#empty-chats').classList.toggle('hidden', state.chats.size > 0);
    for (const chat of chats) {
      const li = el('li', 'chat-item');
      if (chat.id === state.activeId) li.classList.add('active');
      if (chat.unread) li.classList.add('unread');
      const av = el('span', 'avatar');
      const o = others(chat);
      if (chat.isGroup || o.length !== 1) groupAvatar(av, chat); else fillAvatar(av, o[0]);
      const info = el('div', 'info');
      const row1 = el('div', 'row');
      row1.append(el('span', 'name', chatName(chat)));
      if (chat.lastMessage) row1.append(el('span', 'time', timeLabel(chat.lastMessage.createdAt)));
      const row2 = el('div', 'row');
      let preview = 'Say hi!';
      if (chat.lastMessage) {
        const who = chat.lastMessage.userId === state.me.id ? 'You: ' : (chat.isGroup ? userName(chat.lastMessage.userId) + ': ' : '');
        preview = who + chat.lastMessage.body;
      }
      row2.append(el('span', 'preview', preview));
      if (chat.unread) row2.append(el('span', 'count', chat.unread > 99 ? '99+' : String(chat.unread)));
      info.append(row1, row2);
      li.append(av, info);
      li.addEventListener('click', () => openChat(chat.id));
      list.append(li);
    }
    const totalUnread = [...state.chats.values()].reduce((n, c) => n + (c.unread || 0), 0);
    document.title = totalUnread ? `(${totalUnread}) txt` : 'txt';
  }
  $('#chat-search').addEventListener('input', renderChatList);

  // ---------- open chat ----------
  async function openChat(id) {
    state.activeId = id;
    history.replaceState(null, '', '#' + id);
    $('#app').classList.add('in-chat');
    $('#no-chat').classList.add('hidden');
    $('#chat-view').classList.remove('hidden');
    $('#chat-menu').classList.add('hidden');
    state.typingTimers.clear();
    renderTyping();
    renderChatHeader();
    renderMessages();
    if (!state.messages.has(id)) await loadMessages(id, true);
    markRead(id);
    if (window.innerWidth > 760) $('#msg-input').focus();
  }

  function closeChat() {
    state.activeId = null;
    history.replaceState(null, '', location.pathname);
    $('#app').classList.remove('in-chat');
    $('#chat-view').classList.add('hidden');
    $('#no-chat').classList.remove('hidden');
    renderChatList();
  }
  $('#btn-back').addEventListener('click', closeChat);

  function renderChatHeader() {
    const chat = state.chats.get(state.activeId);
    if (!chat) return;
    const o = others(chat);
    $('#chat-name').textContent = chatName(chat);
    if (chat.isGroup || o.length !== 1) {
      groupAvatar($('#chat-avatar'), chat);
      $('#chat-sub').textContent = `${chat.members.length} people`;
    } else {
      fillAvatar($('#chat-avatar'), o[0]);
      $('#chat-sub').textContent = '@' + o[0].username;
    }
    $('#menu-rename').classList.toggle('hidden', !chat.isGroup);
  }

  async function loadMessages(id, fresh) {
    const existing = fresh ? [] : (state.messages.get(id) || []);
    const before = existing[0]?.id;
    const { messages, hasMore } = await api(`/api/chats/${id}/messages${before ? '?before=' + before : ''}`);
    state.messages.set(id, [...messages, ...existing]);
    state.hasMore.set(id, hasMore);
    if (state.activeId === id) {
      const box = $('#messages');
      const oldHeight = box.scrollHeight;
      renderMessages(fresh);
      if (!fresh) box.scrollTop = box.scrollHeight - oldHeight;
    }
  }

  function markRead(id) {
    const chat = state.chats.get(id);
    if (chat && chat.unread) { chat.unread = 0; renderChatList(); }
    api(`/api/chats/${id}/read`, { body: {} }).catch(() => {});
  }

  function renderMessages(scrollToEnd = true) {
    const box = $('#messages');
    const id = state.activeId;
    const chat = state.chats.get(id);
    const list = state.messages.get(id) || [];
    box.textContent = '';
    if (state.hasMore.get(id)) {
      const more = el('button', 'btn small ghost load-more', 'Load older messages');
      more.addEventListener('click', () => loadMessages(id, false));
      box.append(more);
    }
    let lastDay = '';
    let prev = null;
    for (const m of list) {
      const day = new Date(m.createdAt).toDateString();
      if (day !== lastDay) { box.append(el('div', 'day', dayLabel(m.createdAt))); lastDay = day; prev = null; }
      const mine = m.userId === state.me.id;
      const wrap = el('div', 'msg' + (mine ? ' mine' : '') + (m.pending ? ' pending' : ''));
      const sameAsPrev = prev && prev.userId === m.userId && m.createdAt - prev.createdAt < 5 * 60e3;
      if (!mine && chat?.isGroup && !sameAsPrev) wrap.append(el('div', 'who', userName(m.userId)));
      wrap.append(el('div', 'bubble', m.body));
      const next = list[list.indexOf(m) + 1];
      const lastInRun = !next || next.userId !== m.userId || next.createdAt - m.createdAt > 5 * 60e3;
      if (lastInRun) wrap.append(el('div', 'stamp', m.pending ? 'Sending…' : timeLabel(m.createdAt)));
      box.append(wrap);
      prev = m;
    }
    if (list.length === 0 && !state.hasMore.get(id)) {
      box.append(el('div', 'day', 'No messages yet. Say hi!'));
    }
    if (scrollToEnd) box.scrollTop = box.scrollHeight;
  }

  function renderTyping() {
    const names = [...state.typingTimers.keys()].map(userName);
    $('#typing').textContent = names.length ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…` : '';
  }

  // ---------- incoming messages ----------
  function onMessage(m) {
    const list = state.messages.get(m.chatId);
    if (list) {
      const pendingIdx = list.findIndex((x) => x.pending && x.userId === m.userId && x.body === m.body);
      if (pendingIdx > -1) list.splice(pendingIdx, 1);
      if (!list.some((x) => x.id === m.id)) list.push(m);
    }
    const chat = state.chats.get(m.chatId);
    if (chat) {
      chat.lastMessage = m;
      const viewing = m.chatId === state.activeId && document.visibilityState === 'visible';
      if (m.userId !== state.me.id) {
        if (viewing) markRead(m.chatId); else chat.unread = (chat.unread || 0) + 1;
        state.typingTimers.delete(m.userId);
        renderTyping();
      }
    }
    if (m.chatId === state.activeId) {
      const box = $('#messages');
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 150;
      renderMessages(false);
      if (nearBottom || m.userId === state.me.id) box.scrollTop = box.scrollHeight;
    }
    renderChatList();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.activeId) markRead(state.activeId);
  });

  // ---------- composer ----------
  const input = $('#msg-input');
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  let lastTyping = 0;
  input.addEventListener('input', () => {
    autosize();
    if (Date.now() - lastTyping > 2000 && input.value.trim() && state.activeId) {
      lastTyping = Date.now();
      state.socket.emit('typing', { chatId: state.activeId });
    }
  });
  input.addEventListener('keydown', (e) => {
    const touch = matchMedia('(pointer: coarse)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !touch) { e.preventDefault(); send(); }
  });
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });

  function send() {
    const body = input.value.trim();
    const chatId = state.activeId;
    if (!body || !chatId) return;
    input.value = '';
    autosize();
    lastTyping = 0;
    const temp = { id: 'tmp' + Date.now(), chatId, userId: state.me.id, body, createdAt: Date.now(), pending: true };
    state.messages.get(chatId)?.push(temp);
    renderMessages();
    state.socket.timeout(10000).emit('send', { chatId, body }, (err, res) => {
      const list = state.messages.get(chatId) || [];
      if (err || res?.error) {
        const i = list.indexOf(temp);
        if (i > -1) list.splice(i, 1);
        if (state.activeId === chatId) { renderMessages(); input.value = body; autosize(); }
        toast(res?.error || 'Message not sent. Check your connection.');
      }
    });
    if (window.innerWidth > 760) input.focus();
  }

  // ---------- chat menu ----------
  $('#btn-chat-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#chat-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', () => $('#chat-menu').classList.add('hidden'));

  $('#menu-rename').addEventListener('click', () => {
    const chat = state.chats.get(state.activeId);
    openModal('Rename group', (body) => {
      const form = el('form', 'inline-form');
      const inp = el('input');
      inp.maxLength = 50; inp.value = chat.name || ''; inp.placeholder = 'Group name';
      const btn = el('button', 'btn primary', 'Save');
      form.append(inp, btn);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api(`/api/chats/${chat.id}/rename`, { body: { name: inp.value } }); closeModal(); }
        catch (err) { toast(err.message); }
      });
      body.append(form);
      setTimeout(() => inp.focus(), 50);
    });
  });

  $('#menu-members').addEventListener('click', () => {
    const chat = state.chats.get(state.activeId);
    openModal('Members', (body) => {
      chat.members.forEach((m) => body.append(personRow(m, m.id === state.me.id ? [] : friendActionFor(m))));
    });
  });

  $('#menu-leave').addEventListener('click', async () => {
    const chat = state.chats.get(state.activeId);
    if (!confirm(`Leave "${chatName(chat)}"? Its messages will disappear from your list.`)) return;
    try { await api(`/api/chats/${chat.id}/leave`, { body: {} }); } catch (err) { toast(err.message); }
  });

  // ---------- modal ----------
  let modalKind = null;
  function openModal(title, build, kind = null) {
    modalKind = kind;
    $('#modal-title').textContent = title;
    const body = $('#modal-body');
    body.textContent = '';
    build(body);
    $('#modal').classList.remove('hidden');
  }
  function closeModal() { $('#modal').classList.add('hidden'); modalKind = null; }
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  function personRow(user, actions = [], tag = 'div') {
    const row = el(tag, 'person');
    const av = el('span', 'avatar');
    fillAvatar(av, user);
    const info = el('div', 'info');
    info.append(el('div', null, user.id === state.me.id ? `${user.displayName} (you)` : user.displayName), el('small', null, '@' + user.username));
    const act = el('div', 'actions');
    actions.forEach((a) => act.append(a));
    row.append(av, info, act);
    return row;
  }
  function button(text, cls, fn) {
    const b = el('button', 'btn small ' + cls, text);
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await fn(); } catch (err) { toast(err.message); } finally { b.disabled = false; }
    });
    return b;
  }
  function friendActionFor(user) {
    const f = state.friends;
    if (f.friends.some((x) => x.id === user.id)) return [button('Message', 'primary', () => startChat([user.id]))];
    if (f.outgoing.some((x) => x.id === user.id)) return [el('span', 'hint', 'Requested')];
    return [button('Add', 'primary', async () => {
      setFriends(await api('/api/friends/request', { body: { username: user.username } }));
      toast('Friend request sent');
      closeModal();
    })];
  }

  // ---------- friends ----------
  $('#btn-friends').addEventListener('click', openFriends);
  $('#empty-add').addEventListener('click', openFriends);
  function openFriends() { openModal('Friends', renderFriendsBody, 'friends'); }
  function renderFriendsModal() {
    const body = $('#modal-body');
    const typed = body.querySelector('input')?.value || '';
    body.textContent = '';
    renderFriendsBody(body);
    body.querySelector('input').value = typed;
  }
  function renderFriendsBody(body) {
    const form = el('form', 'inline-form');
    const inp = el('input');
    inp.placeholder = 'Friend\u2019s username';
    inp.autocapitalize = 'off';
    inp.spellcheck = false;
    const btn = el('button', 'btn primary', 'Add');
    form.append(inp, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!inp.value.trim()) return;
      try {
        setFriends(await api('/api/friends/request', { body: { username: inp.value } }));
        toast('Friend request sent');
        inp.value = '';
        renderFriendsModal();
      } catch (err) { toast(err.message); }
    });
    body.append(form);
    const mine = el('p', 'hint');
    mine.textContent = `Your username is @${state.me.username}. Share it so friends can add you.`;
    body.append(mine);

    const { friends, incoming, outgoing } = state.friends;
    if (incoming.length) {
      body.append(el('div', 'section-title', 'Friend requests'));
      incoming.forEach((u) => body.append(personRow(u, [
        button('Accept', 'primary', async () => { setFriends(await api('/api/friends/accept', { body: { userId: u.id } })); renderFriendsModal(); }),
        button('No', 'ghost', async () => { setFriends(await api('/api/friends/remove', { body: { userId: u.id } })); renderFriendsModal(); }),
      ])));
    }
    body.append(el('div', 'section-title', `Friends (${friends.length})`));
    if (!friends.length) body.append(el('p', 'hint', 'No friends yet. Add someone by their username above.'));
    friends.forEach((u) => body.append(personRow(u, [
      button('Message', 'primary', () => startChat([u.id])),
      button('Remove', 'ghost danger', async () => {
        if (!confirm(`Remove ${u.displayName} as a friend?`)) return;
        setFriends(await api('/api/friends/remove', { body: { userId: u.id } }));
        renderFriendsModal();
      }),
    ])));
    if (outgoing.length) {
      body.append(el('div', 'section-title', 'Waiting for them to accept'));
      outgoing.forEach((u) => body.append(personRow(u, [
        button('Cancel', 'ghost', async () => { setFriends(await api('/api/friends/remove', { body: { userId: u.id } })); renderFriendsModal(); }),
      ])));
    }
  }

  async function startChat(memberIds, name) {
    const { chat } = await api('/api/chats', { body: { memberIds, name } });
    state.chats.set(chat.id, chat);
    rememberUsers(chat.members);
    closeModal();
    renderChatList();
    openChat(chat.id);
  }

  // ---------- new chat ----------
  $('#btn-new').addEventListener('click', () => {
    openModal('New chat', (body) => {
      const { friends } = state.friends;
      if (!friends.length) {
        body.append(el('p', 'hint', 'You need friends before you can start a chat.'));
        body.append(button('Add friends', 'primary', async () => { closeModal(); openFriends(); }));
        return;
      }
      const form = el('form', 'stack');
      const nameInput = el('input');
      nameInput.placeholder = 'Group name (optional)';
      nameInput.maxLength = 50;
      form.append(el('p', 'hint', 'Pick one friend for a private chat, or more for a group.'));
      form.append(nameInput);
      const listWrap = el('div');
      friends.forEach((u) => {
        const row = personRow(u, [], 'label');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.value = u.id;
        row.append(cb);
        listWrap.append(row);
      });
      form.append(listWrap);
      const go = el('button', 'btn primary wide', 'Start chat');
      form.append(go);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const ids = [...form.querySelectorAll('input[type=checkbox]:checked')].map((c) => Number(c.value));
        if (!ids.length) return toast('Pick at least one friend.');
        go.disabled = true;
        try { await startChat(ids, nameInput.value); } catch (err) { toast(err.message); } finally { go.disabled = false; }
      });
      body.append(form);
    });
  });

  // ---------- profile ----------
  $('#btn-profile').addEventListener('click', () => {
    openModal('Profile', (body) => {
      body.append(personRow(state.me));
      const form = el('form', 'stack');
      const lab = el('label', null, 'Your name');
      const inp = el('input');
      inp.maxLength = 40;
      inp.value = state.me.displayName;
      lab.append(inp);
      const save = el('button', 'btn primary wide', 'Save name');
      form.append(lab, save);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const { user } = await api('/api/me', { method: 'PATCH', body: { displayName: inp.value } });
          state.me = user;
          state.users.set(user.id, user);
          fillAvatar($('#my-avatar'), user);
          toast('Saved');
          closeModal();
        } catch (err) { toast(err.message); }
      });
      body.append(form);
      body.append(el('p', 'hint', 'Only friends you accept can message you. Chats are only visible to the people in them.'));
      const out = button('Log out', 'ghost danger wide', async () => {
        await api('/api/logout', { body: {} });
        location.hash = '';
        location.reload();
      });
      body.append(out);
    });
  });

  // ---------- boot ----------
  api('/api/me').then(({ user }) => (user ? start(user) : showAuth())).catch(showAuth);
})();
