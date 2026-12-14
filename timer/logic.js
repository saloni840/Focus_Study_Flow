(() => {
  'use strict';

  const KEYS = {
    TASKS: 'tasks',
    NOTES: 'notes',
    TOTAL_FOCUS_SEC: 'totalFocusTime',
    POMODORO_COUNT: 'pomodoroCount',
    DAILY_FOCUS: 'studyflow_daily_focus',
    DAILY_GOAL_MIN: 'studyflow_daily_goal_min',
    THEME: 'studyflow_theme',
    CLOCK_STATE: 'studyflow_clock_state',
    LAPS_TOTAL: 'studyflow_laps_total_count'
  };

  const POMO_MS = { work: 25 * 60000, short: 5 * 60000, long: 15 * 60000 };
  const $ = id => document.getElementById(id);

  // ---------- Safe Storage & Formatting ----------
  const storage = {
    get(key, fallback = null) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch { return fallback; }
    },
    set(key, val) {
      try { localStorage.setItem(key, val); } catch {}
    },
    getJSON(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
    }
  };

  const todayKey = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const escapeHtml = s => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function formatMs(ms, showCs = false) {
    const safe = Math.max(0, ms);
    const totalSec = Math.floor(safe / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const cs = String(Math.floor((safe % 1000) / 10)).padStart(2, '0');
    const main = h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return { main, ms: `.${cs}`, full: showCs ? `${main}.${cs}` : main };
  }

  // ---------- Toast & Desktop Notifications ----------
  let toastTimer = null;
  function showToast(title, msg) {
    $('notificationTitle').textContent = title;
    $('notificationMessage').textContent = msg;
    $('notification').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('notification').classList.remove('show'), 3200);
  }

  function updateNotifyUI() {
    if (!('Notification' in window)) { $('notifyBtn').style.display = 'none'; return; }
    const perm = Notification.permission;
    $('notifyBtn').classList.toggle('enabled', perm === 'granted');
    $('notifyBtnText').textContent = perm === 'granted' ? 'Alerts On' : perm === 'denied' ? 'Blocked' : 'Alerts';
  }

  async function requestDesktopAlerts() {
    if (!('Notification' in window)) return;
    try {
      const perm = await Notification.requestPermission();
      updateNotifyUI();
      if (perm === 'granted') {
        showToast('Alerts Enabled', 'Desktop alerts active even when minimized.');
        new Notification('StudyFlow Alerts On', { body: 'You will be alerted when a session completes.' });
      }
    } catch {
      showToast('Info', 'Desktop alerts work best over http://localhost or HTTPS.');
    }
  }

  function sendDesktopAlert(title, body) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification(title, { body }); } catch {}
    }
  }

  // ---------- Background Heartbeat (Web Worker + Fallback) ----------
  let worker = null;
  let fallbackTimer = null;

  function startHeartbeat() {
    stopHeartbeat();
    const interval = clock.mode === 'stopwatch' ? 80 : 250;
    try {
      const code = `let t=null;onmessage=e=>{if(e.data.cmd==='start'){clearInterval(t);t=setInterval(()=>postMessage(1),e.data.ms);}else{clearInterval(t);}};`;
      worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })));
      worker.onmessage = syncClock;
      worker.postMessage({ cmd: 'start', ms: interval });
    } catch {
      worker = null;
      fallbackTimer = setInterval(syncClock, interval);
    }
  }

  function stopHeartbeat() {
    if (worker) { worker.terminate(); worker = null; }
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
  }

  // ---------- Clock Engine (Timer, Pomodoro, Stopwatch) ----------
  let clock = {
    mode: 'timer',
    isRunning: false,
    initialMs: 60 * 60000,
    remainingMs: 60 * 60000,
    endTimestamp: null,
    elapsedMs: 0,
    startTimestamp: null,
    lastFocusSyncAt: null,
    focusCarryMs: 0,
    laps: [],
    pomoPhase: 'work',
    pomoRound: 1,
    activeTaskId: null
  };

  let tasks = storage.getJSON(KEYS.TASKS, []);

  function saveClock() {
    storage.set(KEYS.CLOCK_STATE, JSON.stringify(clock));
  }

  function creditFocusMs(ms) {
    if (ms <= 0) return;
    clock.focusCarryMs += ms;
    const sec = Math.floor(clock.focusCarryMs / 1000);
    if (sec <= 0) return;
    clock.focusCarryMs -= sec * 1000;

    storage.set(KEYS.TOTAL_FOCUS_SEC, String(parseInt(storage.get(KEYS.TOTAL_FOCUS_SEC, '0'), 10) + sec));
    const daily = storage.getJSON(KEYS.DAILY_FOCUS, {});
    const key = todayKey();
    daily[key] = (daily[key] || 0) + sec;
    storage.set(KEYS.DAILY_FOCUS, JSON.stringify(daily));

    if (clock.activeTaskId) {
      const task = tasks.find(t => t.id === clock.activeTaskId);
      if (task) {
        task.timeSpentSec = (task.timeSpentSec || 0) + sec;
        storage.set(KEYS.TASKS, JSON.stringify(tasks));
      }
    }
    updateStatsUI();
  }

  function syncClock() {
    const now = Date.now();
    if (clock.isRunning) {
      if (clock.mode === 'stopwatch') {
        clock.elapsedMs = Math.max(0, now - clock.startTimestamp);
        if (clock.lastFocusSyncAt) creditFocusMs(now - clock.lastFocusSyncAt);
        clock.lastFocusSyncAt = now;
      } else {
        clock.remainingMs = Math.max(0, clock.endTimestamp - now);
        const counting = !(clock.mode === 'pomodoro' && clock.pomoPhase !== 'work');
        if (counting && clock.lastFocusSyncAt) {
          creditFocusMs(Math.min(now, clock.endTimestamp) - clock.lastFocusSyncAt);
        }
        clock.lastFocusSyncAt = now;
        if (clock.remainingMs <= 0) { completeCountdown(); return; }
      }
    }
    renderClockUI();
    renderPipUI();
    saveClock();
  }

  function startClock() {
    if (clock.isRunning) return;
    const now = Date.now();
    if (clock.mode !== 'stopwatch' && clock.remainingMs <= 0) clock.remainingMs = clock.initialMs;

    clock.isRunning = true;
    clock.lastFocusSyncAt = now;
    if (clock.mode === 'stopwatch') {
      clock.startTimestamp = now - clock.elapsedMs;
      $('timerStatus').textContent = 'Stopwatch Running...';
    } else {
      clock.endTimestamp = now + clock.remainingMs;
      $('timerStatus').textContent = clock.mode === 'pomodoro' && clock.pomoPhase !== 'work' ? 'Break Time...' : 'Focusing...';
    }
    $('startBtnText').textContent = 'Running';
    startHeartbeat();
    syncClock();
  }

  function pauseClock() {
    if (!clock.isRunning) return;
    syncClock();
    clock.isRunning = false;
    clock.endTimestamp = clock.startTimestamp = clock.lastFocusSyncAt = null;
    stopHeartbeat();
    $('timerStatus').textContent = 'Paused';
    $('startBtnText').textContent = 'Resume';
    renderClockUI();
    renderPipUI();
    saveClock();
  }

  function resetClock() {
    clock.isRunning = false;
    clock.endTimestamp = clock.startTimestamp = clock.lastFocusSyncAt = null;
    clock.focusCarryMs = 0;
    stopHeartbeat();

    if (clock.mode === 'stopwatch') {
      clock.elapsedMs = 0;
      clock.laps = [];
      $('timerStatus').textContent = 'Ready to measure';
    } else {
      clock.remainingMs = clock.initialMs;
      $('timerStatus').textContent = 'Ready to start';
    }
    $('startBtnText').textContent = 'Start';
    renderClockUI();
    renderPipUI();
    saveClock();
  }

  function addSessionCount() {
    const next = parseInt(storage.get(KEYS.POMODORO_COUNT, '0'), 10) + 1;
    storage.set(KEYS.POMODORO_COUNT, String(next));
    $('pomodoroCount').textContent = String(next);
    renderAchievements();
  }

  function completeCountdown() {
    clock.isRunning = false;
    clock.endTimestamp = clock.lastFocusSyncAt = null;
    clock.remainingMs = 0;
    stopHeartbeat();
    playChime();

    if (clock.mode === 'timer') {
      addSessionCount();
      $('timerStatus').textContent = 'Session Complete!';
      $('startBtnText').textContent = 'Restart';
      showToast('Session Complete!', 'Great focus session!');
      sendDesktopAlert('StudyFlow — Session Complete!', 'Your study timer finished.');
    } else {
      if (clock.pomoPhase === 'work') {
        addSessionCount();
        clock.pomoPhase = clock.pomoRound >= 4 ? 'long' : 'short';
        clock.pomoRound = clock.pomoRound >= 4 ? 1 : clock.pomoRound + 1;
        showToast('Break Time!', clock.pomoPhase === 'long' ? 'Take a 15-min long break.' : 'Take a 5-min short break.');
        sendDesktopAlert('StudyFlow — Break Time!', 'Focus round complete.');
      } else {
        clock.pomoPhase = 'work';
        showToast('Back to Focus!', 'Break finished.');
        sendDesktopAlert('StudyFlow — Focus Time!', 'Ready for the next round.');
      }
      clock.initialMs = POMO_MS[clock.pomoPhase];
      clock.remainingMs = clock.initialMs;
      $('timerStatus').textContent = 'Phase Complete — Ready';
      $('startBtnText').textContent = 'Start';
    }
    renderTasks();
    renderClockUI();
    renderPipUI();
    saveClock();
  }

  function switchMode(mode) {
    if (clock.mode === mode) return;
    if (clock.isRunning) pauseClock();
    clock.mode = mode;

    if (mode === 'timer') {
      const active = document.querySelector('.duration-btn.active');
      clock.initialMs = (active ? parseInt(active.dataset.minutes, 10) : 60) * 60000;
      clock.remainingMs = clock.initialMs;
      $('timerStatus').textContent = 'Ready to start';
    } else if (mode === 'pomodoro') {
      clock.initialMs = POMO_MS[clock.pomoPhase];
      clock.remainingMs = clock.initialMs;
      $('timerStatus').textContent = 'Ready to start';
    } else {
      $('timerStatus').textContent = clock.elapsedMs > 0 ? 'Paused' : 'Ready to measure';
    }
    $('startBtnText').textContent = mode === 'stopwatch' && clock.elapsedMs > 0 ? 'Resume' : 'Start';
    renderClockUI();
    renderPipUI();
    saveClock();
  }

  function recordLap() {
    if (clock.mode !== 'stopwatch') return;
    syncClock();
    if (clock.elapsedMs <= 0) return showToast('Start Stopwatch', 'Start the stopwatch before recording a lap.');
    const prev = clock.laps[0]?.totalMs || 0;
    clock.laps.unshift({ number: clock.laps.length + 1, totalMs: clock.elapsedMs, splitMs: Math.max(0, clock.elapsedMs - prev) });
    storage.set(KEYS.LAPS_TOTAL, String(parseInt(storage.get(KEYS.LAPS_TOTAL, '0'), 10) + 1));
    renderLapsUI();
    renderAchievements();
    saveClock();
  }

  function renderLapsUI() {
    $('lapCount').textContent = String(clock.laps.length);
    $('lapsList').innerHTML = clock.laps.length === 0
      ? '<div class="laps-empty">Start stopwatch and press <strong>Lap</strong> to record splits.</div>'
      : clock.laps.map(l => `
          <div class="lap-row">
            <span>Lap #${l.number}</span>
            <span class="lap-split">+${formatMs(l.splitMs, true).full}</span>
            <span>${formatMs(l.totalMs, true).full}</span>
          </div>`).join('');
  }

  function renderClockUI() {
    document.querySelectorAll('.mode-tab').forEach(b => b.classList.toggle('active', b.dataset.mode === clock.mode));
    $('timerCard').classList.toggle('stopwatch-theme', clock.mode === 'stopwatch');
    $('timerCard').classList.toggle('break-theme', clock.mode === 'pomodoro' && clock.pomoPhase !== 'work');

    $('timerSettingsPanel').style.display = clock.mode === 'timer' ? 'block' : 'none';
    $('pomodoroSettingsPanel').style.display = clock.mode === 'pomodoro' ? 'block' : 'none';
    $('stopwatchLapsPanel').style.display = clock.mode === 'stopwatch' ? 'block' : 'none';
    $('lapBtn').style.display = clock.mode === 'stopwatch' ? 'inline-flex' : 'none';
    $('skipPhaseBtn').style.display = clock.mode === 'pomodoro' ? 'inline-flex' : 'none';
    $('timerMsText').style.display = clock.mode === 'stopwatch' ? 'inline' : 'none';

    if (clock.mode === 'stopwatch') {
      $('modeHeading').textContent = 'Study Stopwatch';
      $('modeSubheading').textContent = 'Tracks open-ended study time & laps';
      const fmt = formatMs(clock.elapsedMs, true);
      $('timerMainText').textContent = fmt.main;
      $('timerMsText').textContent = fmt.ms;
      $('progressBar').style.width = `${((clock.elapsedMs % 60000) / 60000) * 100}%`;
      document.title = clock.isRunning ? `⏱ ${fmt.main} • Stopwatch` : 'StudyFlow — Focus Timer & Stopwatch';
      renderLapsUI();
    } else {
      const isPomo = clock.mode === 'pomodoro';
      $('modeHeading').textContent = isPomo ? `Pomodoro (${clock.pomoPhase})` : 'Deep Focus Timer';
      $('modeSubheading').textContent = isPomo ? `Round ${clock.pomoRound} of 4` : 'Set your study duration and start focusing';
      if (isPomo) {
        $('pomoWorkBadge').classList.toggle('active', clock.pomoPhase === 'work');
        $('pomoShortBadge').classList.toggle('active', clock.pomoPhase === 'short');
        $('pomoLongBadge').classList.toggle('active', clock.pomoPhase === 'long');
        $('pomoRoundText').textContent = `Round ${clock.pomoRound} of 4 • Auto-advances with alert`;
      } else {
        document.querySelectorAll('.duration-btn').forEach(b => b.classList.toggle('active', parseInt(b.dataset.minutes, 10) * 60000 === clock.initialMs));
      }
      const fmt = formatMs(clock.remainingMs);
      $('timerMainText').textContent = fmt.main;
      $('progressBar').style.width = `${clock.initialMs > 0 ? 100 - (clock.remainingMs / clock.initialMs) * 100 : 0}%`;
      document.title = clock.isRunning ? `▶ ${fmt.main} • StudyFlow` : 'StudyFlow — Focus Timer & Stopwatch';
    }

    const linked = tasks.find(t => t.id === clock.activeTaskId);
    $('activeTaskName').textContent = linked ? `Focusing on: ${linked.title}` : 'No task linked — pick one from Study Tasks';
    $('clearActiveTaskBtn').style.display = linked ? 'inline-block' : 'none';
    $('bgSyncPill').querySelector('span:last-child').textContent = clock.isRunning ? 'Background Sync Active' : 'Background Ready';
  }

  // ---------- Floating Picture-in-Picture Mini Window ----------
  let pipWin = null;
  async function togglePipWindow() {
    if (!('documentPictureInPicture' in window)) {
      return showToast('Unsupported Browser', 'Use Chrome/Edge for floating mini window. Tab title & alerts still work!');
    }
    if (pipWin && !pipWin.closed) { pipWin.close(); pipWin = null; return; }
    try {
      pipWin = await window.documentPictureInPicture.requestWindow({ width: 320, height: 200 });
      pipWin.document.body.innerHTML = `
        <style>
          body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
          font-family:sans-serif;color:#fff;background:linear-gradient(135deg,#4f46e5,#7c3aed);text-align:center;}
          body.sw{background:linear-gradient(135deg,#0f766e,#0284c7);}
          #pipTime{font-size:44px;font-weight:800;font-family:monospace;margin:6px 0 12px;}
          button{border:none;border-radius:999px;padding:7px 14px;font-weight:700;cursor:pointer;margin:0 3px;}
        </style>
        <div id="pipMode">Timer</div><div id="pipTime">60:00</div>
        <div><button id="pS">Start</button><button id="pP">Pause</button><button id="pL" style="display:none">Lap</button><button id="pR">Reset</button></div>`;
      pipWin.document.getElementById('pS').onclick = startClock;
      pipWin.document.getElementById('pP').onclick = pauseClock;
      pipWin.document.getElementById('pL').onclick = recordLap;
      pipWin.document.getElementById('pR').onclick = resetClock;
      pipWin.addEventListener('pagehide', () => { pipWin = null; });
      renderPipUI();
    } catch { showToast('Blocked', 'Could not open Mini Window.'); }
  }

  function renderPipUI() {
    if (!pipWin || pipWin.closed) return;
    const d = pipWin.document;
    d.body.classList.toggle('sw', clock.mode === 'stopwatch');
    d.getElementById('pL').style.display = clock.mode === 'stopwatch' ? 'inline-block' : 'none';
    d.getElementById('pipMode').textContent = clock.mode.toUpperCase();
    d.getElementById('pipTime').textContent = clock.mode === 'stopwatch'
      ? formatMs(clock.elapsedMs, true).full : formatMs(clock.remainingMs).main;
  }

  // ---------- Web Audio: Chime + Ambient Soundscape ----------
  let audioCtx = null, masterGain = null;
  const sounds = new Map();

  function getAudio() {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      masterGain = audioCtx.createGain();
      masterGain.gain.value = Number($('masterVolume').value) / 100;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function playChime() {
    try {
      const ctx = getAudio();
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + i * 0.14;
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.01, t);
        g.gain.exponentialRampToValueAtTime(0.22, t + 0.04);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.8);
        osc.connect(g); g.connect(ctx.destination);
        osc.start(t); osc.stop(t + 0.85);
      });
    } catch {}
  }

  function makeNoise(ctx, brown) {
    const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), ch = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < ch.length; i++) {
      const w = Math.random() * 2 - 1;
      ch[i] = brown ? (last = (last + 0.02 * w) / 1.02) * 3 : w * 0.5;
    }
    return buf;
  }

  function toggleSound(kind, btn) {
    if (sounds.has(kind)) {
      sounds.get(kind)(); sounds.delete(kind); btn.classList.remove('playing'); return;
    }
    const ctx = getAudio(), g = ctx.createGain();
    g.connect(masterGain);

    if (kind === 'binaural') {
      const m = ctx.createChannelMerger(2), l = ctx.createOscillator(), r = ctx.createOscillator();
      l.frequency.value = 200; r.frequency.value = 240; g.gain.value = 0.14;
      l.connect(m, 0, 0); r.connect(m, 0, 1); m.connect(g); l.start(); r.start();
      sounds.set(kind, () => { l.stop(); r.stop(); g.disconnect(); });
    } else {
      const src = ctx.createBufferSource(), f = ctx.createBiquadFilter();
      src.buffer = makeNoise(ctx, kind !== 'rain');
      src.loop = true;
      f.type = kind === 'rain' ? 'bandpass' : 'lowpass';
      f.frequency.value = kind === 'rain' ? 1100 : kind === 'fire' ? 240 : 380;
      g.gain.value = kind === 'rain' ? 0.3 : 0.42;
      src.connect(f); f.connect(g); src.start();
      sounds.set(kind, () => { src.stop(); g.disconnect(); });
    }
    btn.classList.add('playing');
  }

  // ---------- Tasks, Stats, Achievements & Notes ----------
  let currentFilter = 'all';
  let searchText = '';

  function saveTasks() {
    storage.set(KEYS.TASKS, JSON.stringify(tasks));
    renderTasks();
    updateStatsUI();
    renderAchievements();
  }

  function renderTasks() {
    const order = { high: 3, medium: 2, low: 1 };
    const list = tasks
      .filter(t => currentFilter === 'pending' ? !t.completed : currentFilter === 'completed' ? t.completed : currentFilter === 'high' ? t.priority === 'high' : true)
      .filter(t => !searchText || t.title.toLowerCase().includes(searchText))
      .sort((a, b) => (a.completed - b.completed) || (order[b.priority] - order[a.priority]) || (b.id - a.id));

    $('emptyState').style.display = list.length ? 'none' : 'block';
    $('taskList').innerHTML = list.map(t => `
      <div class="task-item ${t.completed ? 'completed' : ''} ${clock.activeTaskId === t.id ? 'focused-task' : ''}" data-id="${t.id}">
        <div class="task-checkbox" data-act="toggle">${t.completed ? '<i class="fas fa-check"></i>' : ''}</div>
        <div class="task-content">
          <div class="task-title">${escapeHtml(t.title)}</div>
          <div class="task-meta">
            <span>${escapeHtml(t.category)}</span>
            <span>${Math.floor((t.timeSpentSec || 0) / 60)}m focused</span>
            <span class="task-priority priority-${escapeHtml(t.priority)}">${escapeHtml(t.priority)}</span>
          </div>
        </div>
        <div class="task-actions">
          <button class="action-btn ${clock.activeTaskId === t.id ? 'active-focus-btn' : ''}" data-act="focus" title="Focus on task"><i class="fas fa-crosshairs"></i></button>
          <button class="action-btn" data-act="edit" title="Edit"><i class="fas fa-edit"></i></button>
          <button class="action-btn delete-btn" data-act="delete" title="Delete"><i class="fas fa-trash"></i></button>
        </div>
      </div>`).join('');
  }

  function computeStreak(daily) {
    let streak = 0;
    const cur = new Date();
    if ((daily[todayKey(cur)] || 0) < 60) cur.setDate(cur.getDate() - 1);
    while ((daily[todayKey(cur)] || 0) >= 60) { streak++; cur.setDate(cur.getDate() - 1); }
    return streak;
  }

  function updateStatsUI() {
    const totalSec = parseInt(storage.get(KEYS.TOTAL_FOCUS_SEC, '0'), 10);
    $('totalFocusTime').textContent = `${Math.floor(totalSec / 3600)}h ${Math.floor((totalSec % 3600) / 60)}m`;
    $('pomodoroCount').textContent = storage.get(KEYS.POMODORO_COUNT, '0');

    const done = tasks.filter(t => t.completed).length;
    $('totalTasks').textContent = String(tasks.length);
    $('completedTasks').textContent = String(done);
    $('pendingTasks').textContent = String(tasks.length - done);
    $('tasksCompleted').textContent = String(done);

    const daily = storage.getJSON(KEYS.DAILY_FOCUS, {});
    const todayMins = Math.floor((daily[todayKey()] || 0) / 60);
    const goal = parseInt(storage.get(KEYS.DAILY_GOAL_MIN, '120'), 10);
    $('todayMinutesText').textContent = String(todayMins);
    $('dailyGoalText').textContent = String(goal);
    $('goalFill').style.width = `${Math.min(100, Math.round((todayMins / Math.max(1, goal)) * 100))}%`;
    $('studyStreak').textContent = String(computeStreak(daily));
  }

  function renderAchievements() {
    const sec = parseInt(storage.get(KEYS.TOTAL_FOCUS_SEC, '0'), 10);
    const sess = parseInt(storage.get(KEYS.POMODORO_COUNT, '0'), 10);
    const done = tasks.filter(t => t.completed).length;
    const laps = parseInt(storage.get(KEYS.LAPS_TOTAL, '0'), 10);
    const streak = computeStreak(storage.getJSON(KEYS.DAILY_FOCUS, {}));

    const badges = [
      { title: 'First Step', desc: 'Complete 1 session', icon: 'fa-seedling', ok: sess >= 1 },
      { title: 'Deep Diver', desc: 'Focus 60 total minutes', icon: 'fa-water', ok: sec >= 3600 },
      { title: 'Task Crusher', desc: 'Complete 5 tasks', icon: 'fa-check-double', ok: done >= 5 },
      { title: 'Lap Sprinter', desc: 'Record 5 stopwatch laps', icon: 'fa-stopwatch', ok: laps >= 5 },
      { title: 'Streak Keeper', desc: '3-day study streak', icon: 'fa-fire', ok: streak >= 3 },
      { title: 'Focus Master', desc: 'Reach 5 hours focus', icon: 'fa-crown', ok: sec >= 18000 }
    ];
    const unlocked = badges.filter(b => b.ok);
    $('activeBadgeTitle').textContent = unlocked.length ? unlocked[unlocked.length - 1].title : 'Focus Starter';
    $('achievementsGrid').innerHTML = badges.map(b => `
      <div class="ach-card ${b.ok ? 'unlocked' : ''}">
        <div class="ach-icon"><i class="fas ${b.icon}"></i></div>
        <div><div class="ach-title">${b.title}</div><div class="ach-desc">${b.desc}</div></div>
      </div>`).join('');
  }

  // ---------- Event Bindings & Init ----------
  document.querySelectorAll('.mode-tab').forEach(b => b.onclick = () => switchMode(b.dataset.mode));
  $('startBtn').onclick = startClock;
  $('pauseBtn').onclick = pauseClock;
  $('resetBtn').onclick = resetClock;
  $('lapBtn').onclick = recordLap;
  $('clearLapsBtn').onclick = () => { clock.laps = []; renderLapsUI(); saveClock(); };
  $('logStopwatchBtn').onclick = () => {
    syncClock();
    if (clock.elapsedMs < 10000) return showToast('Too Short', 'Run stopwatch at least 10 seconds.');
    addSessionCount();
    showToast('Session Logged!', `Saved ${formatMs(clock.elapsedMs).main} study session.`);
  };
  $('skipPhaseBtn').onclick = () => {
    if (clock.mode !== 'pomodoro') return;
    pauseClock();
    if (clock.pomoPhase === 'work') {
      clock.pomoPhase = clock.pomoRound >= 4 ? 'long' : 'short';
      clock.pomoRound = clock.pomoRound >= 4 ? 1 : clock.pomoRound + 1;
    } else {
      clock.pomoPhase = 'work';
    }
    clock.initialMs = POMO_MS[clock.pomoPhase];
    resetClock();
  };

  document.querySelectorAll('.duration-btn').forEach(b => b.onclick = () => {
    switchMode('timer');
    document.querySelectorAll('.duration-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    clock.initialMs = parseInt(b.dataset.minutes, 10) * 60000;
    resetClock();
  });

  $('setCustomBtn').onclick = () => {
    const mins = parseInt($('customDuration').value, 10);
    if (!mins || mins < 1 || mins > 720) return showToast('Invalid', 'Enter 1–720 minutes.');
    switchMode('timer');
    document.querySelectorAll('.duration-btn').forEach(x => x.classList.remove('active'));
    clock.initialMs = mins * 60000;
    $('customDuration').value = '';
    resetClock();
    showToast('Custom Set', `Timer set to ${mins} min.`);
  };

  [['pomoWorkBadge', 'work'], ['pomoShortBadge', 'short'], ['pomoLongBadge', 'long']].forEach(([id, phase]) => {
    $(id).onclick = () => {
      pauseClock(); clock.pomoPhase = phase; clock.initialMs = POMO_MS[phase]; resetClock();
    };
  });

  $('clearActiveTaskBtn').onclick = () => { clock.activeTaskId = null; renderClockUI(); renderTasks(); saveClock(); };

  document.querySelectorAll('.sound-tile').forEach(b => b.onclick = () => toggleSound(b.dataset.sound, b));
  $('masterVolume').oninput = e => { if (masterGain) masterGain.gain.value = Number(e.target.value) / 100; };
  $('stopAllSoundsBtn').onclick = () => {
    sounds.forEach(stop => stop()); sounds.clear();
    document.querySelectorAll('.sound-tile').forEach(b => b.classList.remove('playing'));
  };

  $('taskList').onclick = e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = Number(btn.closest('.task-item').dataset.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return;
    if (btn.dataset.act === 'toggle') { task.completed = !task.completed; saveTasks(); }
    else if (btn.dataset.act === 'focus') { clock.activeTaskId = clock.activeTaskId === id ? null : id; renderClockUI(); renderTasks(); saveClock(); }
    else if (btn.dataset.act === 'edit') { const n = prompt('Edit task:', task.title); if (n && n.trim()) { task.title = n.trim(); saveTasks(); renderClockUI(); } }
    else if (btn.dataset.act === 'delete') { tasks = tasks.filter(t => t.id !== id); if (clock.activeTaskId === id) clock.activeTaskId = null; saveTasks(); renderClockUI(); }
  };

  document.querySelectorAll('.filter-btn').forEach(b => b.onclick = () => {
    currentFilter = b.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    renderTasks();
  });

  $('taskSearchInput').oninput = e => { searchText = e.target.value.trim().toLowerCase(); renderTasks(); };
  $('openAddTaskBtn').onclick = () => { $('addTaskModal').classList.add('active'); $('taskTitle').focus(); };
  $('closeAddTaskBtn').onclick = $('cancelAddTaskBtn').onclick = () => { $('addTaskModal').classList.remove('active'); $('taskTitle').value = ''; };
  $('confirmAddTaskBtn').onclick = () => {
    const title = $('taskTitle').value.trim();
    if (!title) return showToast('Error', 'Please enter a task title.');
    tasks.push({ id: Date.now(), title, priority: $('taskPriority').value, category: $('taskCategory').value, completed: false, timeSpentSec: 0 });
    $('addTaskModal').classList.remove('active');
    $('taskTitle').value = '';
    saveTasks();
    showToast('Task Added', title);
  };
  $('taskTitle').onkeypress = e => { if (e.key === 'Enter') $('confirmAddTaskBtn').click(); };
  $('clearCompletedBtn').onclick = () => { tasks = tasks.filter(t => !t.completed); saveTasks(); };

  $('achievementsBtn').onclick = () => { renderAchievements(); $('achievementsModal').classList.add('active'); };
  $('closeAchievementsBtn').onclick = () => $('achievementsModal').classList.remove('active');
  window.onclick = e => {
    if (e.target === $('addTaskModal')) $('addTaskModal').classList.remove('active');
    if (e.target === $('achievementsModal')) $('achievementsModal').classList.remove('active');
  };

  let notesTimer = null;
  const updateWords = () => {
    const w = $('notesContent').value.trim();
    $('notesWordCount').textContent = `${w ? w.split(/\s+/).length : 0} words`;
  };
  $('notesContent').oninput = () => {
    updateWords();
    clearTimeout(notesTimer);
    notesTimer = setTimeout(() => storage.set(KEYS.NOTES, $('notesContent').value), 1200);
  };
  $('saveNotesBtn').onclick = () => { storage.set(KEYS.NOTES, $('notesContent').value); showToast('Saved', 'Notes saved.'); };
  $('exportNotesBtn').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([$('notesContent').value], { type: 'text/markdown' }));
    a.download = `studyflow-notes-${todayKey()}.md`;
    a.click();
  };
  $('clearNotesBtn').onclick = () => { if (confirm('Clear all notes?')) { $('notesContent').value = ''; storage.set(KEYS.NOTES, ''); updateWords(); } };

  $('notifyBtn').onclick = requestDesktopAlerts;
  $('pipBtn').onclick = togglePipWindow;
  $('themeToggleBtn').onclick = () => {
    const dark = !document.body.classList.contains('dark');
    document.body.classList.toggle('dark', dark);
    $('themeIcon').className = dark ? 'fas fa-sun' : 'fas fa-moon';
    $('themeLabel').textContent = dark ? 'Light' : 'Dark';
    storage.set(KEYS.THEME, dark ? 'dark' : 'light');
  };
  $('editGoalBtn').onclick = () => {
    const val = parseInt(prompt('Daily focus goal (minutes):', storage.get(KEYS.DAILY_GOAL_MIN, '120')), 10);
    if (val > 0 && val <= 1440) { storage.set(KEYS.DAILY_GOAL_MIN, String(val)); updateStatsUI(); }
  };

  document.addEventListener('visibilitychange', syncClock);
  window.addEventListener('focus', syncClock);
  window.addEventListener('pageshow', syncClock);
  window.addEventListener('beforeunload', saveClock);

  document.addEventListener('DOMContentLoaded', () => {
    if (storage.get(KEYS.THEME) === 'dark') $('themeToggleBtn').click();
    updateNotifyUI();
    $('notesContent').value = storage.get(KEYS.NOTES, '');
    updateWords();

    clock = { ...clock, ...storage.getJSON(KEYS.CLOCK_STATE, {}) };
    if (clock.isRunning) {
      const now = Date.now();
      if (clock.mode === 'stopwatch') {
        if (clock.lastFocusSyncAt) creditFocusMs(now - clock.lastFocusSyncAt);
        clock.lastFocusSyncAt = now;
        clock.elapsedMs = Math.max(0, now - clock.startTimestamp);
        $('timerStatus').textContent = 'Stopwatch Running...';
        $('startBtnText').textContent = 'Running';
        startHeartbeat();
      } else {
        const rem = clock.endTimestamp - now;
        if (clock.lastFocusSyncAt && !(clock.mode === 'pomodoro' && clock.pomoPhase !== 'work')) {
          creditFocusMs(Math.min(now, clock.endTimestamp) - clock.lastFocusSyncAt);
        }
        if (rem <= 0) completeCountdown();
        else {
          clock.remainingMs = rem;
          clock.lastFocusSyncAt = now;
          $('timerStatus').textContent = 'Focusing...';
          $('startBtnText').textContent = 'Running';
          startHeartbeat();
        }
      }
    }
    updateStatsUI();
    renderTasks();
    renderAchievements();
    renderClockUI();
  });
})();